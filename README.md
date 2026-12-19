# TGTG Telegram Bot 🤖

Bot Telegram configurable pour surveiller tes favoris **Too Good To Go** avec **notifications en temps quasi-réel**.

## ✨ Caractéristiques

- ✅ **Polling configurable** (défaut: 15 min pour éviter les bans)
- 🔔 **Notifications Telegram** (nouveau stock, épuisé, changements)
- 📊 **Suivi multi-favoris** avec historique
- 🔐 **Sessions persistantes** (emails, tokens, préférences sauvegardés)
- 🐳 **Déploiement Docker** simple et rapide

## 🚀 Démarrage rapide

### 1. Créer un bot Telegram

- Va sur https://t.me/BotFather
- Tape `/newbot`
- Récupère ton **token**

### 2. Configurer

```bash
cp .env.example .env
# Édite .env et ajoute ton TELEGRAM_BOT_TOKEN
```

### 3. Déployer

```bash
docker-compose up -d
docker-compose logs -f tgtg-bot
```

### 4. Utiliser

Dans Telegram:
```
/login ton.email@gmail.com
/pin <code_reçu>
/favorites
/check
/interval 600
```

## ⚙️ Configuration

| Variable | Défaut | Description |
|----------|--------|-------------|
| `TELEGRAM_BOT_TOKEN` | - | Token du bot (obligatoire) |
| `POLL_INTERVAL` | 900 | Intervalle en secondes (15 min) |

## 📋 Commandes

- `/login <email>` - Se connecter
- `/pin <code>` - Valider
- `/favorites` - Voir favoris
- `/check` - Vérifier tout de suite
- `/interval <sec>` - Changer intervalle
- `/status` - Statut du bot

## 🛑 Arrêter

```bash
docker-compose down
```
