import TelegramBot from 'node-telegram-bot-api';
import axios, { AxiosInstance } from 'axios';
import * as fs from 'fs';
import * as path from 'path';

// ============================================================================
// CONFIGURATION
// ============================================================================

interface Config {
  telegramToken: string;
  pollInterval: number; // en secondes (défaut 900 = 15 min)
  dataDir: string;
}

interface Credentials {
  accessToken: string;
  refreshToken: string;
  userId: string;
  lastRefresh: number;
}

interface UserSession {
  email: string;
  credentials?: Credentials;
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

interface TGTGItem {
  item: {
    item_id: string;
    display_name: string;
  };
  store: {
    store_id: string;
    store_name: string;
  };
  items_available: number;
  distance?: number;
}

// ============================================================================
// CLASSE PRINCIPALE DU BOT
// ============================================================================

class TGTGTelegramBot {
  private bot: TelegramBot;
  private tgtgApi: AxiosInstance;
  private config: Config;
  private sessions: Map<string, UserSession> = new Map();
  private pollInterval: NodeJS.Timeout | null = null;
  private isPolling = false;

  constructor(telegramToken: string, pollInterval: number = 900) {
    this.config = {
      telegramToken,
      pollInterval,
      dataDir: process.env.DATA_DIR || './data',
    };

    // Créer le dossier de données s'il n'existe pas
    if (!fs.existsSync(this.config.dataDir)) {
      fs.mkdirSync(this.config.dataDir, { recursive: true });
    }

    // Initialiser le bot Telegram
    this.bot = new TelegramBot(telegramToken, { polling: true });

    // Initialiser le client TGTG
    this.tgtgApi = axios.create({
      baseURL: 'https://apptoogoodtogo.com/api',
      headers: {
        'User-Agent': 'TooGoodToGo/24.8.11 (29805) (iPhone/Unknown; iOS 17.5.1; Scale/3.00)',
        'Content-Type': 'application/json',
      },
    });

    this.loadSessions();
    this.setupBotHandlers();

    // Démarrer le polling si des sessions authentifiées existent déjà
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

  private async initiateTGTGLogin(chatId: number, email: string): Promise<void> {
    try {
      console.log(`[→] Login initié pour ${email}`);

      await this.tgtgApi.post('/auth/v1/requestToken', {
        device_type: 'UNKNOWN',
        email: email,
      });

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
      await this.bot.sendMessage(chatId, '❌ Pas d\'email trouvé. Commence par /login <email>');
      return;
    }

    try {
      console.log(`[→] Validation du PIN pour ${session.email}`);

      const response = await this.tgtgApi.post<{
        access_token: string;
        refresh_token: string;
        last_time_token_refreshed: number;
      }>('/auth/v1/validateToken', {
        token: pin,
      });

      const { access_token, refresh_token, last_time_token_refreshed } = response.data;

      // Récupérer l'ID utilisateur
      const userResponse = await this.tgtgApi.get('/account/v1/user', {
        headers: {
          Authorization: `Bearer ${access_token}`,
        },
      });

      session.credentials = {
        accessToken: access_token,
        refreshToken: refresh_token,
        userId: userResponse.data.user_id,
        lastRefresh: last_time_token_refreshed,
      };

      this.saveSession(chatId.toString(), session);

      await this.bot.sendMessage(
        chatId,
        `✅ Connexion réussie!\n\nCommandes disponibles:\n` +
          `/favorites - Voir tes favoris\n` +
          `/check - Vérifier tout de suite\n` +
          `/settings - Configurer les notifications\n` +
          `/interval <secondes> - Changer l'intervalle de vérification`
      );

      // Démarrer le polling si ce n'est pas déjà fait
      this.startPolling();
    } catch (error) {
      console.error('[✗] Erreur lors de la validation du PIN:', error);
      await this.bot.sendMessage(chatId, '❌ PIN incorrect ou expiré.');
    }
  }

  // ========================================================================
  // RÉCUPÉRATION DES DONNÉES TGTG
  // ========================================================================

  private async getFavorites(chatId: string): Promise<TGTGItem[] | null> {
    const session = this.getOrCreateSession(chatId);

    if (!session.credentials) {
      return null;
    }

    try {
      await this.refreshTokenIfNeeded(session);

      const response = await this.tgtgApi.post<{
        items: TGTGItem[];
      }>(
        '/discover/v1/feed',
        {
          origin: {
            latitude: 48.8566,
            longitude: 2.3522,
          },
          radius: 50000,
          page_size: 400,
        },
        {
          headers: {
            Authorization: `Bearer ${session.credentials.accessToken}`,
          },
        }
      );

      return response.data.items;
    } catch (error) {
      console.error(`[✗] Erreur lors de la récupération des favoris pour ${chatId}:`, error);
      return null;
    }
  }

  private async refreshTokenIfNeeded(session: UserSession): Promise<void> {
    if (!session.credentials) return;

    const now = Date.now() / 1000;
    const lastRefresh = session.credentials.lastRefresh || 0;
    const tokenAge = now - lastRefresh;

    // Rafraîchir si le token a plus de 3 heures
    if (tokenAge > 3 * 3600) {
      try {
        const response = await this.tgtgApi.post<{
          access_token: string;
          refresh_token: string;
          last_time_token_refreshed: number;
        }>('/auth/v1/refreshToken', {
          refresh_token: session.credentials.refreshToken,
        });

        session.credentials.accessToken = response.data.access_token;
        session.credentials.refreshToken = response.data.refresh_token;
        session.credentials.lastRefresh = response.data.last_time_token_refreshed;

        // Trouver le chatId pour sauvegarder la session
        for (const [chatId, s] of this.sessions) {
          if (s === session) {
            this.saveSession(chatId, session);
            break;
          }
        }
        console.log('[✓] Token rafraîchi');
      } catch (error) {
        console.error('[✗] Erreur lors du rafraîchissement du token:', error);
      }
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

      // Mettre à jour le nom affiché si on l'a maintenant
      if (favorite.displayName === favorite.id) {
        favorite.displayName = item.item.display_name;
      }

      const wasAvailable = favorite.lastAvailable > 0;
      const isNowAvailable = item.items_available > 0;

      if (isNowAvailable && !wasAvailable && session.notificationSettings.onNew) {
        const message = `🎉 <b>${item.store.store_name}</b>\n` +
          `📦 ${item.item.display_name}\n` +
          `✅ <b>${item.items_available} article(s)</b> disponible(s)!`;
        await this.bot.sendMessage(chatId, message, { parse_mode: 'HTML' });
        console.log(`[📨] ${chatId}: Notification NEW envoyée`);
      }

      if (!isNowAvailable && wasAvailable && session.notificationSettings.onSoldOut) {
        const message = `😢 <b>${item.store.store_name}</b>\n` +
          `${item.item.display_name}\n` +
          `❌ Plus disponible`;
        await this.bot.sendMessage(chatId, message, { parse_mode: 'HTML' });
        console.log(`[📨] ${chatId}: Notification SOLD OUT envoyée`);
      }

      const stockDiff = item.items_available - favorite.lastAvailable;
      if (stockDiff !== 0 && isNowAvailable && favorite.lastAvailable > 0 && session.notificationSettings.onStockChange) {
        const change = stockDiff > 0 ? `+${stockDiff}` : `${stockDiff}`;
        const message = `📊 <b>${item.store.store_name}</b>\n` +
          `${item.item.display_name}\n` +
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

    // Première vérification immédiate
    this.checkAndNotify().catch(console.error);

    // Puis périodiquement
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
    // /start
    this.bot.onText(/\/start/, async (msg) => {
      const chatId = msg.chat.id;
      await this.bot.sendMessage(
        chatId,
        `👋 Bienvenue sur le TGTG Bot!\n\n` +
          `Pour commencer:\n` +
          `/login <email> - Se connecter avec son compte TGTG\n` +
          `/help - Voir toutes les commandes`
      );
    });

    // /help
    this.bot.onText(/\/help/, async (msg) => {
      const chatId = msg.chat.id;
      const help = `📋 <b>Commandes disponibles:</b>\n\n` +
        `<b>Authentification:</b>\n` +
        `/login <email> - Se connecter\n` +
        `/pin <code> - Valider le code reçu par email\n\n` +
        `<b>Gestion des favoris:</b>\n` +
        `/favorites - Lister tes favoris TGTG\n` +
        `/add <id> - Ajouter un favori à surveiller\n` +
        `/remove <id> - Supprimer un favori\n\n` +
        `<b>Notifications:</b>\n` +
        `/check - Vérifier tout de suite\n` +
        `/settings - Configurer les notifications\n\n` +
        `<b>Configuration:</b>\n` +
        `/interval <secondes> - Changer l'intervalle de polling\n` +
        `/status - Voir le statut du bot`;

      await this.bot.sendMessage(chatId, help, { parse_mode: 'HTML' });
    });

    // /login <email>
    this.bot.onText(/\/login (.+)/, async (msg, match) => {
      const chatId = msg.chat.id;
      const email = match![1];

      await this.initiateTGTGLogin(chatId, email);
    });

    // /pin <code>
    this.bot.onText(/\/pin (.+)/, async (msg, match) => {
      const chatId = msg.chat.id;
      const pin = match![1];

      await this.completeTGTGLogin(chatId, pin);
    });

    // /favorites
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

      // Récupérer les favoris TGTG de l'utilisateur
      const favoritesIds = Array.from(session.favorites.keys());

      if (favoritesIds.length === 0) {
        // Afficher les articles disponibles pour aider à choisir quoi surveiller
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
        message += `   ${item.item.display_name}\n`;
        message += `   ${item.items_available} article(s) disponible(s)\n`;
        message += `   <code>/remove ${item.item.item_id}</code>\n\n`;
      }

      await this.bot.sendMessage(chatId, message, { parse_mode: 'HTML' });
    });

    // /add <item_id>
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

    // /remove <item_id>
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

    // /check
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

    // /interval <secondes>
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

    // /status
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

    // /settings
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

const pollInterval = parseInt(process.env.POLL_INTERVAL || '900', 10); // 15 min par défaut

const bot = new TGTGTelegramBot(token, pollInterval);
bot.start();
