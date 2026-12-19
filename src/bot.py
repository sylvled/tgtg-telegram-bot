#!/usr/bin/env python3
import os
import json
import time
import threading
import logging
import datetime
from pathlib import Path
from typing import Dict, Optional

import telebot
from tgtg_client import TGTGClient, TGTGPollingTimeout

logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
log = logging.getLogger(__name__)

TOKEN = os.environ['TELEGRAM_BOT_TOKEN']
POLL_INTERVAL = int(os.getenv('POLL_INTERVAL', '900'))
DATA_DIR = Path(os.getenv('DATA_DIR', './data'))
DATA_DIR.mkdir(exist_ok=True)

bot = telebot.TeleBot(TOKEN)

# ============================================================================
# SESSIONS
# ============================================================================

class Session:
    def __init__(self, email='', credentials=None, favorites=None, notification_settings=None):
        self.email = email
        self.credentials = credentials  # {'access_token', 'refresh_token', 'cookie'}
        self.favorites: Dict[str, dict] = favorites or {}
        self.notification_settings = notification_settings or {
            'on_new': True, 'on_sold_out': True, 'on_stock_change': True
        }

sessions: Dict[str, Session] = {}
tgtg_clients: Dict[str, TGTGClient] = {}
pending_logins: Dict[str, threading.Thread] = {}
sessions_lock = threading.Lock()

def session_file(chat_id: str) -> Path:
    return DATA_DIR / f'session_{chat_id}.json'

def load_sessions():
    for f in DATA_DIR.glob('session_*.json'):
        chat_id = f.stem.replace('session_', '')
        try:
            data = json.loads(f.read_text())
            s = Session(
                email=data.get('email', ''),
                credentials=data.get('credentials'),
                favorites=data.get('favorites', {}),
                notification_settings=data.get('notification_settings', {
                    'on_new': True, 'on_sold_out': True, 'on_stock_change': True
                }),
            )
            sessions[chat_id] = s
            if s.credentials:
                tgtg_clients[chat_id] = TGTGClient(
                    email=s.email,
                    access_token=s.credentials.get('access_token', ''),
                    refresh_token=s.credentials.get('refresh_token', ''),
                    datadome_cookie=s.credentials.get('datadome_cookie', ''),
                )
        except Exception as e:
            log.error(f'Erreur chargement session {chat_id}: {e}')
    log.info(f'[✓] {len(sessions)} session(s) chargée(s)')

def save_session(chat_id: str, session: Session):
    try:
        data = {
            'email': session.email,
            'credentials': session.credentials,
            'favorites': session.favorites,
            'notification_settings': session.notification_settings,
        }
        session_file(chat_id).write_text(json.dumps(data, indent=2))
    except Exception as e:
        log.error(f'Erreur sauvegarde session {chat_id}: {e}')

def get_or_create_session(chat_id: str) -> Session:
    if chat_id not in sessions:
        sessions[chat_id] = Session()
    return sessions[chat_id]

# ============================================================================
# TGTG
# ============================================================================

def get_items(chat_id: str):
    client = tgtg_clients.get(chat_id)
    if not client:
        return None
    try:
        return client.get_items(page_size=400, favorites_only=False)
    except Exception as e:
        log.error(f'Erreur get_items {chat_id}: {e}')
        return None

# ============================================================================
# LOGIN
# ============================================================================

def do_login(chat_id: str, email: str):
    """Tourne dans un thread séparé. Poll automatiquement jusqu'à ce que l'utilisateur clique le lien."""
    try:
        client = TGTGClient(email=email)
        polling_id = client.login()
        credentials = client.poll_login(polling_id)

        with sessions_lock:
            session = get_or_create_session(chat_id)
            session.credentials = credentials
            tgtg_clients[chat_id] = TGTGClient(
                email=email,
                access_token=credentials['access_token'],
                refresh_token=credentials['refresh_token'],
                datadome_cookie=credentials.get('datadome_cookie', ''),
            )
            save_session(chat_id, session)

        bot.send_message(
            chat_id,
            '✅ Connexion réussie!\n\n'
            'Commandes disponibles:\n'
            '/favorites - Voir tes favoris\n'
            '/check - Vérifier tout de suite\n'
            '/settings - Configurer les notifications\n'
            '/interval &lt;secondes&gt; - Changer l\'intervalle de vérification',
            parse_mode='HTML'
        )
        start_polling_if_needed()
    except TGTGPollingTimeout:
        bot.send_message(chat_id, '⏰ Délai expiré — tu n\'as pas cliqué le lien à temps. Réessaie avec /login')
    except Exception as e:
        log.error(f'Login échoué pour {chat_id}: {e}')
        bot.send_message(chat_id, f'❌ Connexion échouée. Réessaie avec /login')
    finally:
        pending_logins.pop(chat_id, None)

# ============================================================================
# POLLING
# ============================================================================

polling_timer: Optional[threading.Timer] = None
is_polling = False
poll_interval = POLL_INTERVAL

def check_and_notify():
    global polling_timer
    log.info(f'[🔍] Vérification ({datetime.datetime.now().strftime("%H:%M:%S")})')
    for chat_id, session in list(sessions.items()):
        _check_user(chat_id, session)
    polling_timer = threading.Timer(poll_interval, check_and_notify)
    polling_timer.daemon = True
    polling_timer.start()

def _check_user(chat_id: str, session: Session):
    if not session.credentials:
        return

    items = get_items(chat_id)
    if items is None:
        return

    tracked_ids = set(session.favorites.keys())
    tracked = [i for i in items if i['item']['item_id'] in tracked_ids]
    log.info(f'[{chat_id}] {len(tracked)} favori(s)')

    for item in tracked:
        item_id = item['item']['item_id']
        fav = session.favorites[item_id]
        name = item['item'].get('name', item_id)
        store = item['store']['store_name']
        available = item['items_available']
        was_available = fav.get('last_available', 0) > 0

        if fav.get('display_name') == item_id:
            fav['display_name'] = name

        if available > 0 and not was_available and session.notification_settings.get('on_new'):
            bot.send_message(chat_id,
                f'🎉 <b>{store}</b>\n📦 {name}\n✅ <b>{available} article(s)</b> disponible(s)!',
                parse_mode='HTML')
            log.info(f'[📨] {chat_id}: NEW')

        if available == 0 and was_available and session.notification_settings.get('on_sold_out'):
            bot.send_message(chat_id,
                f'😢 <b>{store}</b>\n{name}\n❌ Plus disponible',
                parse_mode='HTML')
            log.info(f'[📨] {chat_id}: SOLD OUT')

        diff = available - fav.get('last_available', 0)
        if diff != 0 and available > 0 and fav.get('last_available', 0) > 0 and session.notification_settings.get('on_stock_change'):
            change = f'+{diff}' if diff > 0 else str(diff)
            bot.send_message(chat_id,
                f'📊 <b>{store}</b>\n{name}\nStock: {change} (maintenant <b>{available}</b>)',
                parse_mode='HTML')
            log.info(f'[📨] {chat_id}: STOCK CHANGE')

        fav['last_available'] = available
        fav['last_notified'] = int(time.time() * 1000)

    save_session(chat_id, session)

def start_polling_if_needed():
    global is_polling
    if is_polling:
        return
    is_polling = True
    log.info(f'[⚙️] Polling démarré: toutes les {poll_interval}s')
    t = threading.Thread(target=check_and_notify, daemon=True)
    t.start()

def change_interval(new_interval: int):
    global poll_interval, polling_timer, is_polling
    if new_interval < 60:
        new_interval = 60
    poll_interval = new_interval
    if polling_timer:
        polling_timer.cancel()
        is_polling = False
        start_polling_if_needed()

# ============================================================================
# HANDLERS
# ============================================================================

@bot.message_handler(commands=['start'])
def cmd_start(msg):
    bot.send_message(msg.chat.id,
        '👋 Bienvenue sur le TGTG Bot!\n\n'
        'Pour commencer:\n'
        '/login &lt;email&gt; - Se connecter avec ton compte TGTG\n'
        '/help - Voir toutes les commandes',
        parse_mode='HTML'
    )

@bot.message_handler(commands=['help'])
def cmd_help(msg):
    bot.send_message(msg.chat.id,
        '📋 <b>Commandes disponibles:</b>\n\n'
        '<b>Authentification:</b>\n'
        '/login &lt;email&gt; - Se connecter (lien envoyé par email)\n\n'
        '<b>Gestion des favoris:</b>\n'
        '/favorites - Lister les articles disponibles\n'
        '/add &lt;id&gt; - Ajouter un article à surveiller\n'
        '/remove &lt;id&gt; - Supprimer un article\n\n'
        '<b>Notifications:</b>\n'
        '/check - Vérifier tout de suite\n'
        '/settings - Voir les paramètres de notification\n\n'
        '<b>Configuration:</b>\n'
        '/interval &lt;secondes&gt; - Changer l\'intervalle de polling\n'
        '/status - Voir le statut du bot',
        parse_mode='HTML'
    )

@bot.message_handler(commands=['login'])
def cmd_login(msg):
    chat_id = str(msg.chat.id)
    parts = msg.text.split(maxsplit=1)
    if len(parts) < 2:
        bot.send_message(msg.chat.id, '❌ Usage: /login ton@email.com')
        return
    email = parts[1].strip()

    if chat_id in pending_logins and pending_logins[chat_id].is_alive():
        bot.send_message(msg.chat.id, '⏳ Un login est déjà en cours, clique sur le lien dans ton email.')
        return

    session = get_or_create_session(chat_id)
    session.email = email
    save_session(chat_id, session)

    bot.send_message(msg.chat.id,
        f'📧 Magic link envoyé à <b>{email}</b>\n\n'
        '➡️ Clique sur le lien dans l\'email (sur PC, pas téléphone).\n'
        '✅ La confirmation est automatique — attends quelques secondes.',
        parse_mode='HTML'
    )

    t = threading.Thread(target=do_login, args=(chat_id, email), daemon=True)
    pending_logins[chat_id] = t
    t.start()

@bot.message_handler(commands=['favorites'])
def cmd_favorites(msg):
    chat_id = str(msg.chat.id)
    session = get_or_create_session(chat_id)
    if not session.credentials:
        bot.send_message(msg.chat.id, '❌ Tu dois d\'abord te connecter avec /login')
        return

    items = get_items(chat_id)
    if items is None:
        bot.send_message(msg.chat.id, '❌ Erreur lors de la récupération des articles')
        return

    fav_ids = set(session.favorites.keys())

    if not fav_ids:
        text = 'ℹ️ Tu n\'as pas encore de favoris surveillés.\n\n'
        if items:
            text += '📋 <b>Articles dans ta zone:</b>\n\n'
            for item in items[:20]:
                avail = item['items_available']
                status = '✅' if avail > 0 else '⬜'
                text += f'{status} <b>{item["store"]["store_name"]}</b> — {avail} dispo\n'
                text += f'   <code>/add {item["item"]["item_id"]}</code>\n\n'
        else:
            text += 'Aucun article trouvé dans ta zone.'
        bot.send_message(msg.chat.id, text, parse_mode='HTML')
        return

    tracked = [i for i in items if i['item']['item_id'] in fav_ids]
    text = '⭐ <b>Tes favoris surveillés:</b>\n\n'
    for item in tracked:
        avail = item['items_available']
        status = '✅' if avail > 0 else '❌'
        text += f'{status} <b>{item["store"]["store_name"]}</b>\n'
        text += f'   {item["item"].get("name", "")}\n'
        text += f'   {avail} article(s) disponible(s)\n'
        text += f'   <code>/remove {item["item"]["item_id"]}</code>\n\n'
    bot.send_message(msg.chat.id, text, parse_mode='HTML')

@bot.message_handler(commands=['add'])
def cmd_add(msg):
    chat_id = str(msg.chat.id)
    session = get_or_create_session(chat_id)
    if not session.credentials:
        bot.send_message(msg.chat.id, '❌ Tu dois d\'abord te connecter avec /login')
        return
    parts = msg.text.split(maxsplit=1)
    if len(parts) < 2:
        bot.send_message(msg.chat.id, '❌ Usage: /add &lt;item_id&gt;', parse_mode='HTML')
        return
    item_id = parts[1].strip()
    if item_id in session.favorites:
        bot.send_message(msg.chat.id, f'ℹ️ Déjà surveillé: <code>{item_id}</code>', parse_mode='HTML')
        return
    session.favorites[item_id] = {'id': item_id, 'display_name': item_id, 'last_available': 0, 'last_notified': 0}
    save_session(chat_id, session)
    bot.send_message(msg.chat.id, f'✅ Ajouté: <code>{item_id}</code>', parse_mode='HTML')
    start_polling_if_needed()

@bot.message_handler(commands=['remove'])
def cmd_remove(msg):
    chat_id = str(msg.chat.id)
    session = get_or_create_session(chat_id)
    parts = msg.text.split(maxsplit=1)
    if len(parts) < 2:
        bot.send_message(msg.chat.id, '❌ Usage: /remove &lt;item_id&gt;', parse_mode='HTML')
        return
    item_id = parts[1].strip()
    if item_id not in session.favorites:
        bot.send_message(msg.chat.id, f'ℹ️ Non surveillé: <code>{item_id}</code>', parse_mode='HTML')
        return
    del session.favorites[item_id]
    save_session(chat_id, session)
    bot.send_message(msg.chat.id, f'✅ Retiré: <code>{item_id}</code>', parse_mode='HTML')

@bot.message_handler(commands=['check'])
def cmd_check(msg):
    chat_id = str(msg.chat.id)
    session = get_or_create_session(chat_id)
    if not session.credentials:
        bot.send_message(msg.chat.id, '❌ Tu dois d\'abord te connecter avec /login')
        return
    bot.send_message(msg.chat.id, '🔍 Vérification en cours...')
    _check_user(chat_id, session)
    bot.send_message(msg.chat.id, '✅ Vérification terminée')

@bot.message_handler(commands=['interval'])
def cmd_interval(msg):
    parts = msg.text.split(maxsplit=1)
    if len(parts) < 2 or not parts[1].strip().isdigit():
        bot.send_message(msg.chat.id, '❌ Usage: /interval &lt;secondes&gt;', parse_mode='HTML')
        return
    new_interval = int(parts[1].strip())
    change_interval(new_interval)
    bot.send_message(msg.chat.id,
        f'✅ Intervalle mis à jour: <b>{poll_interval}s</b> ({poll_interval // 60} min)',
        parse_mode='HTML'
    )

@bot.message_handler(commands=['status'])
def cmd_status(msg):
    chat_id = str(msg.chat.id)
    session = get_or_create_session(chat_id)
    text = (
        '📊 <b>Statut du bot:</b>\n\n'
        f'Polling: {"✅" if is_polling else "❌"}\n'
        f'Intervalle: <b>{poll_interval}s</b> ({poll_interval // 60} min)\n'
        f'Authentifié: {"✅" if session.credentials else "❌"}\n'
        f'Favoris surveillés: <b>{len(session.favorites)}</b>\n'
        f'Horaire: {datetime.datetime.now().strftime("%d/%m/%Y %H:%M:%S")}'
    )
    bot.send_message(msg.chat.id, text, parse_mode='HTML')

@bot.message_handler(commands=['settings'])
def cmd_settings(msg):
    chat_id = str(msg.chat.id)
    session = get_or_create_session(chat_id)
    s = session.notification_settings
    text = (
        '⚙️ <b>Paramètres de notification:</b>\n\n'
        f'Nouveau stock: {"✅" if s.get("on_new") else "❌"}\n'
        f'Stock épuisé: {"✅" if s.get("on_sold_out") else "❌"}\n'
        f'Changement de stock: {"✅" if s.get("on_stock_change") else "❌"}'
    )
    bot.send_message(msg.chat.id, text, parse_mode='HTML')

# ============================================================================
# MAIN
# ============================================================================

if __name__ == '__main__':
    load_sessions()
    if any(s.credentials for s in sessions.values()):
        start_polling_if_needed()
    log.info('🤖 Bot TGTG Telegram démarré!')
    bot.infinity_polling()
