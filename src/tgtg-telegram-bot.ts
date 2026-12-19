import TelegramBot from 'node-telegram-bot-api';
import { TgtgClient, TgtgClientCredentials, TgtgClientItemResult } from 'tgtg-client';
import * as fs from 'fs';
import * as path from 'path';

// ============================================================================
// CONFIGURATION
// ============================================================================

interface Config {
  telegramToken: string;
  pollInterval: number;
  dataDir: string;
}

interface StoredCredentials {
  accessToken: string | null;
  refreshToken: string | null;
  userId: string | null;
  accessTokenTtl: number;
}

interface UserSession {
  email: string;
  credentials?: StoredCredentials;
  favorites: Map<string, FavoriteStore>;
  notificationSettings: {
    onNew: boolean;
    onSoldOut: boolean;
    onStockChange: boolean;
  };
}

interface FavoriteStore {
  id: string;
  displayName: string;
  lastAvailable: number;
  lastNotified: number;
}

// ============================================================================
// CLASSE PRINCIPALE DU BOT
// ============================================================================

class TGTGTelegramBot {
  private bot: TelegramBot;
  private config: Config;
  private sessions: Map<string, UserSession> = new Map();
  private tgtgClients: Map<string, TgtgClient> = new Map();
  private pollInterval: NodeJS.Timeout | null = null;
  private isPolling = false;

  constructor(telegramToken: string, pollInterval: number = 900) {
    this.config = {
      telegramToken,
      pollInterval,
      dataDir: process.env.DATA_DIR || './data',
    };

    if (!fs.existsSync(this.config.dataDir)) {
      fs.mkdirSync(this.config.dataDir, { recursive: true });
    }

    this.bot = new TelegramBot(telegramToken, { polling: true });

    this.loadSessions();
    this.setupBotHandlers();

    const hasAuthenticated = Array.from(this.sessions.values()).some((s) => s.credentials);
    if (hasAuthenticated) {
      this.startPolling();
    }
  }

  // ========================================================================
  // GESTION DES SESSIONS
  // ========================================================================

  private getSaveFile(chatId: string): string {
    return path.join(this.config.dataDir, `session_${chatId}.json`);
  }

  private loadSessions(): void {
    try {
      const files = fs.readdirSync(this.config.dataDir);
      files.forEach((file) => {
        if (file.startsWith('session_') && file.endsWith('.json')) {
          const data = fs.readFileSync(path.join(this.config.dataDir, file), 'utf-8');
          const session = JSON.parse(data) as UserSession;
          const chatId = file.replace('session_', '').replace('.json', '');
          session.favorites = new Map(Object.entries(session.favorites || {}));
          this.sessions.set(chatId, session);

          // Recréer le client TgtgClient si credentials existent
          if (session.credentials && session.email) {
            this.initTgtgClient(chatId, session.email, session.credentials);
          }
        }
      });
      console.log(`[✓] ${this.sessions.size} session(s) chargée(s)`);
    } catch (error) {
      console.error('[✗] Erreur lors du chargement des sessions:', error);
    }
  }

  private saveSession(chatId: string, session: UserSession): void {
    try {
      const data = {
        ...session,
        favorites: Object.fromEntries(session.favorites),
      };
      fs.writeFileSync(this.getSaveFile(chatId), JSON.stringify(data, null, 2));
    } catch (error) {
      console.error(`[✗] Erreur lors de la sauvegarde de la session ${chatId}:`, error);
    }
  }

  private getOrCreateSession(chatId: string): UserSession {
    if (!this.sessions.has(chatId.toString())) {
      this.sessions.set(chatId.toString(), {
        email: '',
        favorites: new Map(),
        notificationSettings: {
          onNew: true,
          onSoldOut: true,
          onStockChange: true,
        },
      });
    }
    return this.sessions.get(chatId.toString())!;
  }

  // ========================================================================
  // AUTHENTIFICATION TGTG
  // ========================================================================

  private initTgtgClient(chatId: string, email: string, credentials: StoredCredentials): void {
    const client = new TgtgClient({
      email,
    });
    // La librairie gère les credentials en interne, pas besoin de les passer au constructeur
    this.tgtgClients.set(chatId, client);
  }

  private async initiateTGTGLogin(chatId: number, email: string): Promise<void> {
    try {
      console.log(`[→] Login initié pour ${email}`);

      const client = new TgtgClient({ email });
      const response = await client.requestLoginByEmail();

      const session = this.getOrCreateSession(chatId.toString());
      session.email = email;
      this.saveSession(chatId.toString(), session);

      await this.bot.sendMessage(
        chatId,
        `📧 Lien de connexion envoyé à ${email}\n\nClique sur le lien dans l'email (sur un PC, pas sur le téléphone) et envoie moi le code PIN avec /pin <CODE>`
      );
    } catch (error) {
      console.error('[✗] Erreur lors du login TGTG:', error);
      await this.bot.sendMessage(chatId, '❌ Erreur lors de la tentative de connexion. Vérife ton email.');
    }
  }

  private async completeTGTGLogin(chatId: number, pin: string): Promise<void> {
    const session = this.getOrCreateSession(chatId.toString());

    if (!session.email) {
      await this.bot.sendMessage(chatId, '❌ Pas d\'email trouvé. Commence par /login &lt;email&gt;');
      return;
    }

    try {
      console.log(`[→] Validation du PIN pour ${session.email}`);

      const client = new TgtgClient({ email: session.email });
      await client.authenticate(pin);

      const credentials = client.getCredentials();
      session.credentials = {
        accessToken: credentials.accessToken,
        refreshToken: credentials.refreshToken,
        userId: credentials.userId,
        accessTokenTtl: credentials.accessTokenTtl,
      };

      this.initTgtgClient(chatId.toString(), session.email, session.credentials);
      this.saveSession(chatId.toString(), session);

      await this.bot.sendMessage(
        chatId,
        `✅ Connexion réussie!\n\nCommandes disponibles:\n` +
          `/favorites - Voir tes favoris\n` +
          `/check - Vérifier tout de suite\n` +
          `/settings - Configurer les notifications\n` +
          `/interval &lt;secondes&gt; - Changer l'intervalle de vérification`
      );

      this.startPolling();
    } catch (error) {
      console.error('[✗] Erreur lors de la validation du PIN:', error);
      await this.bot.sendMessage(chatId, '❌ PIN incorrect ou expiré.');
    }
  }

  // ========================================================================
  // RÉCUPÉRATION DES DONNÉES TGTG
  // ========================================================================

  private async getFavorites(chatId: string): Promise<TgtgClientItemResult[] | null> {
    const session = this.getOrCreateSession(chatId);
    const client = this.tgtgClients.get(chatId);

    if (!session.credentials || !client) {
      return null;
    }

    try {
      const items = await client.getItems({
        page_size: 400,
      });

      return items;
    } catch (error) {
      console.error(`[✗] Erreur lors de la récupération des favoris pour ${chatId}:`, error);
      return null;
    }
  }

  // ========================================================================
  // SYSTÈME DE NOTIFICATIONS
  // ========================================================================

  private async checkAndNotify(): Promise<void> {
    console.log(`\n[🔍] Vérification en cours... (${new Date().toLocaleTimeString('fr-FR')})`);
    for (const [chatId] of this.sessions) {
      await this.checkAndNotifyForUser(chatId);
    }
  }

  private async checkAndNotifyForUser(chatId: string): Promise<void> {
    const session = this.sessions.get(chatId);
    if (!session) return;

    if (!session.credentials) {
      console.log(`[⊘] ${chatId}: Pas d'authentification`);
      return;
    }

    const items = await this.getFavorites(chatId);
    if (!items) {
      console.log(`[✗] ${chatId}: Erreur lors de la récupération des données`);
      return;
    }

    const favoriteIds = Array.from(session.favorites.keys());
    const favoriteItems = items.filter((item) => favoriteIds.includes(item.item.item_id));

    console.log(`[${chatId}] ${favoriteItems.length} favori(s) trouvé(s)`);

    for (const item of favoriteItems) {
      const favorite = session.favorites.get(item.item.item_id)!;

      if (favorite.displayName === favorite.id) {
        favorite.displayName = item.item.name;
      }

      const wasAvailable = favorite.lastAvailable > 0;
      const isNowAvailable = item.items_available > 0;

      if (isNowAvailable && !wasAvailable && session.notificationSettings.onNew) {
        const message = `🎉 <b>${item.store.store_name}</b>\n` +
          `📦 ${item.item.name}\n` +
          `✅ <b>${item.items_available} article(s)</b> disponible(s)!`;
        await this.bot.sendMessage(chatId, message, { parse_mode: 'HTML' });
        console.log(`[📨] ${chatId}: Notification NEW envoyée`);
      }

      if (!isNowAvailable && wasAvailable && session.notificationSettings.onSoldOut) {
        const message = `😢 <b>${item.store.store_name}</b>\n` +
          `${item.item.name}\n` +
          `❌ Plus disponible`;
        await this.bot.sendMessage(chatId, message, { parse_mode: 'HTML' });
        console.log(`[📨] ${chatId}: Notification SOLD OUT envoyée`);
      }

      const stockDiff = item.items_available - favorite.lastAvailable;
      if (stockDiff !== 0 && isNowAvailable && favorite.lastAvailable > 0 && session.notificationSettings.onStockChange) {
        const change = stockDiff > 0 ? `+${stockDiff}` : `${stockDiff}`;
        const message = `📊 <b>${item.store.store_name}</b>\n` +
          `${item.item.name}\n` +
          `Stock: ${change} (maintenant <b>${item.items_available}</b>)`;
        await this.bot.sendMessage(chatId, message, { parse_mode: 'HTML' });
        console.log(`[📨] ${chatId}: Notification STOCK CHANGE envoyée`);
      }

      favorite.lastAvailable = item.items_available;
      favorite.lastNotified = Date.now();
    }

    this.saveSession(chatId, session);
  }

  // ========================================================================
  // POLLING
  // ========================================================================

  private startPolling(): void {
    if (this.isPolling) return;

    this.isPolling = true;
    console.log(`[⚙️] Polling démarré: toutes les ${this.config.pollInterval}s`);

    this.checkAndNotify().catch(console.error);

    this.pollInterval = setInterval(() => {
      this.checkAndNotify().catch(console.error);
    }, this.config.pollInterval * 1000);
  }

  public changePollingInterval(newInterval: number): void {
    if (newInterval < 60) {
      console.warn('[⚠️] Intervalle minimum: 60s (pour éviter les bans)');
      newInterval = 60;
    }

    this.config.pollInterval = newInterval;
    console.log(`[⚙️] Intervalle mis à jour: ${newInterval}s`);

    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
      this.isPolling = false;
      this.startPolling();
    }
  }

  // ========================================================================
  // HANDLERS DU BOT
  // ========================================================================

  private setupBotHandlers(): void {
    this.bot.onText(/\/start/, async (msg) => {
      const chatId = msg.chat.id;
      await this.bot.sendMessage(
        chatId,
        `👋 Bienvenue sur le TGTG Bot!\n\n` +
          `Pour commencer:\n` +
          `/login &lt;email&gt; - Se connecter avec son compte TGTG\n` +
          `/help - Voir toutes les commandes`
      );
    });

    this.bot.onText(/\/help/, async (msg) => {
      const chatId = msg.chat.id;
      const help = `📋 <b>Commandes disponibles:</b>\n\n` +
        `<b>Authentification:</b>\n` +
        `/login &lt;email&gt; - Se connecter\n` +
        `/pin &lt;code&gt; - Valider le code reçu par email\n\n` +
        `<b>Gestion des favoris:</b>\n` +
        `/favorites - Lister tes favoris TGTG\n` +
        `/add &lt;id&gt; - Ajouter un favori à surveiller\n` +
        `/remove &lt;id&gt; - Supprimer un favori\n\n` +
        `<b>Notifications:</b>\n` +
        `/check - Vérifier tout de suite\n` +
        `/settings - Configurer les notifications\n\n` +
        `<b>Configuration:</b>\n` +
        `/interval &lt;secondes&gt; - Changer l'intervalle de polling\n` +
        `/status - Voir le statut du bot`;

      await this.bot.sendMessage(chatId, help, { parse_mode: 'HTML' });
    });

    this.bot.onText(/\/login (.+)/, async (msg, match) => {
      const chatId = msg.chat.id;
      const email = match![1];
      await this.initiateTGTGLogin(chatId, email);
    });

    this.bot.onText(/\/pin (.+)/, async (msg, match) => {
      const chatId = msg.chat.id;
      const pin = match![1];
      await this.completeTGTGLogin(chatId, pin);
    });

    this.bot.onText(/\/favorites/, async (msg) => {
      const chatId = msg.chat.id;
      const session = this.getOrCreateSession(chatId.toString());

      if (!session.credentials) {
        await this.bot.sendMessage(chatId, '❌ Tu dois d\'abord te connecter avec /login');
        return;
      }

      const items = await this.getFavorites(chatId.toString());

      if (!items) {
        await this.bot.sendMessage(chatId, '❌ Erreur lors de la récupération des favoris');
        return;
      }

      const favoritesIds = Array.from(session.favorites.keys());

      if (favoritesIds.length === 0) {
        let msg = 'ℹ️ Tu n\'as pas encore de favoris surveillés.\n\n';
        if (items.length > 0) {
          msg += '📋 <b>Articles disponibles dans ta zone:</b>\n\n';
          for (const item of items.slice(0, 20)) {
            const status = item.items_available > 0 ? '✅' : '⬜';
            msg += `${status} <b>${item.store.store_name}</b> — ${item.items_available} dispo\n`;
            msg += `   <code>/add ${item.item.item_id}</code>\n\n`;
          }
        } else {
          msg += 'Aucun article trouvé dans ta zone.';
        }
        await this.bot.sendMessage(chatId, msg, { parse_mode: 'HTML' });
        return;
      }

      let message = '⭐ <b>Tes favoris surveillés:</b>\n\n';
      const trackedItems = items.filter((item) => favoritesIds.includes(item.item.item_id));

      for (const item of trackedItems) {
        const status = item.items_available > 0 ? '✅' : '❌';
        message += `${status} <b>${item.store.store_name}</b>\n`;
        message += `   ${item.item.name}\n`;
        message += `   ${item.items_available} article(s) disponible(s)\n`;
        message += `   <code>/remove ${item.item.item_id}</code>\n\n`;
      }

      await this.bot.sendMessage(chatId, message, { parse_mode: 'HTML' });
    });

    this.bot.onText(/\/add (.+)/, async (msg, match) => {
      const chatId = msg.chat.id;
      const itemId = match![1].trim();
      const session = this.getOrCreateSession(chatId.toString());

      if (!session.credentials) {
        await this.bot.sendMessage(chatId, '❌ Tu dois d\'abord te connecter avec /login');
        return;
      }

      if (session.favorites.has(itemId)) {
        await this.bot.sendMessage(chatId, `ℹ️ L'article <code>${itemId}</code> est déjà surveillé.`, { parse_mode: 'HTML' });
        return;
      }

      session.favorites.set(itemId, {
        id: itemId,
        displayName: itemId,
        lastAvailable: 0,
        lastNotified: 0,
      });
      this.saveSession(chatId.toString(), session);

      await this.bot.sendMessage(chatId, `✅ Article <code>${itemId}</code> ajouté à la surveillance.`, { parse_mode: 'HTML' });

      if (!this.isPolling) this.startPolling();
    });

    this.bot.onText(/\/remove (.+)/, async (msg, match) => {
      const chatId = msg.chat.id;
      const itemId = match![1].trim();
      const session = this.getOrCreateSession(chatId.toString());

      if (!session.favorites.has(itemId)) {
        await this.bot.sendMessage(chatId, `ℹ️ L'article <code>${itemId}</code> n'est pas surveillé.`, { parse_mode: 'HTML' });
        return;
      }

      session.favorites.delete(itemId);
      this.saveSession(chatId.toString(), session);

      await this.bot.sendMessage(chatId, `✅ Article <code>${itemId}</code> retiré de la surveillance.`, { parse_mode: 'HTML' });
    });

    this.bot.onText(/\/check/, async (msg) => {
      const chatId = msg.chat.id;
      const session = this.getOrCreateSession(chatId.toString());

      if (!session.credentials) {
        await this.bot.sendMessage(chatId, '❌ Tu dois d\'abord te connecter avec /login');
        return;
      }

      await this.bot.sendMessage(chatId, '🔍 Vérification en cours...');
      await this.checkAndNotifyForUser(chatId.toString());
      await this.bot.sendMessage(chatId, '✅ Vérification terminée');
    });

    this.bot.onText(/\/interval (\d+)/, async (msg, match) => {
      const chatId = msg.chat.id;
      const newInterval = parseInt(match![1], 10);

      if (isNaN(newInterval)) {
        await this.bot.sendMessage(chatId, '❌ Intervalle invalide');
        return;
      }

      this.changePollingInterval(newInterval);
      await this.bot.sendMessage(
        chatId,
        `✅ Intervalle de polling mis à jour: <b>${newInterval}s</b> (${Math.round(newInterval / 60)} min)`,
        { parse_mode: 'HTML' }
      );
    });

    this.bot.onText(/\/status/, async (msg) => {
      const chatId = msg.chat.id;
      const session = this.getOrCreateSession(chatId.toString());

      const status = `📊 <b>Statut du bot:</b>\n\n` +
        `Polling: ${this.isPolling ? '✅' : '❌'}\n` +
        `Intervalle: <b>${this.config.pollInterval}s</b> (${Math.round(this.config.pollInterval / 60)} min)\n` +
        `Authentifié: ${session.credentials ? '✅' : '❌'}\n` +
        `Favoris surveillés: <b>${session.favorites.size}</b>\n` +
        `Horaire: ${new Date().toLocaleString('fr-FR')}`;

      await this.bot.sendMessage(chatId, status, { parse_mode: 'HTML' });
    });

    this.bot.onText(/\/settings/, async (msg) => {
      const chatId = msg.chat.id;
      const session = this.getOrCreateSession(chatId.toString());

      const settings = session.notificationSettings;
      const message = `⚙️ <b>Paramètres de notification:</b>\n\n` +
        `Nouveau stock: ${settings.onNew ? '✅' : '❌'}\n` +
        `Stock épuisé: ${settings.onSoldOut ? '✅' : '❌'}\n` +
        `Changement de stock: ${settings.onStockChange ? '✅' : '❌'}`;

      await this.bot.sendMessage(chatId, message, { parse_mode: 'HTML' });
    });

    console.log('[✓] Bot handlers configurés');
  }

  public start(): void {
    console.log('🤖 Bot TGTG Telegram démarré!');
  }
}

// ============================================================================
// MAIN
// ============================================================================

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  console.error('❌ TELEGRAM_BOT_TOKEN non défini');
  process.exit(1);
}

const pollInterval = parseInt(process.env.POLL_INTERVAL || '900', 10);

const bot = new TGTGTelegramBot(token, pollInterval);
bot.start();
