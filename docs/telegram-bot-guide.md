# Bond Bot Telegram Guide

Bond Bot receives trading signals from TradingView and places orders on your **Bybit** account (USDT perpetual contracts). You manage everything with chat commands in Telegram.

- [Part 1: For users](#part-1-for-users)
- [Part 2: For admins](#part-2-for-admins)
- [FAQ](#faq)

> Type `/` in the chat with the bot to see the list of commands. If the list does not appear, close the chat with the bot and open it again.

---

## Part 1: For users

### Quick start

1. Ask an admin to authorize your Telegram username (see [Requirements](#1-requirements)).
2. Create an API key on Bybit (see [Create a Bybit API key](#2-create-a-bybit-api-key)).
3. Connect your account, for example a demo account: `/connect demo:test`. Then send the API key and API secret when the bot asks for them.
4. See the list of strategies: `/strategies`.
5. Subscribe to the strategies you want to trade: `/subscribe 1,2`.
6. Check your setup: `/accounts`.

From then on, every signal from a strategy you subscribed to is traded automatically on that account.

### 1. Requirements

- Your Telegram account **must have a username** (set it in *Settings → Username*).
- An admin must add your username to the allowed list. Until then the bot replies:
  `You are not authorized to use this bot.`
- Send `/start` to check. If the bot shows a welcome message and the list of commands, you have access.

### 2. Create a Bybit API key

The bot supports 2 environments. **The API key must be created in the same environment as the account you connect**:

| Environment | Money | Where to create the API key |
|---|---|---|
| **REAL** (mainnet) | Real money | bybit.com, your main account |
| **DEMO** | Virtual money | bybit.com, switch to *Demo Trading*, then create the key there |

When creating the key:

- Choose a **System-generated API key** with **Read-Write** access.
- Enable the **Contract** permissions (Orders and Positions). The account must be a **Unified Trading Account**.
- **Do not enable the Withdraw permission.** The bot never needs it.
- Save the API key and API secret. Bybit shows the secret only once.

> ⚠️ **Close all open positions** on the account before connecting it. When connecting, the bot switches the account to **Hedge mode**, and Bybit does not allow changing the mode while positions are open.

### 3. Connect an account: `/connect`

| Command | Meaning |
|---|---|
| `/connect main` | Connect a **REAL** account named `main` |
| `/connect demo:test` | Connect a **DEMO** account named `test` |

- The part after the `:` is an **account name you choose**. It must not contain spaces.
- ⚠️ **Without `demo:`, the bot treats the account as a real-money account.** For example, `/connect abc` connects a real account named `abc`.

Steps:

1. Send `/connect ...`. The bot asks: `Send the API key for this account.`
2. Send the API key. The bot asks: `Send the API secret for this account.`
3. Send the API secret.
4. On success the bot replies: `Account test connected (DEMO).`

🔒 The bot **deletes the messages containing your API key and secret** as soon as it receives them. Keys are encrypted before they are stored.

If the bot replies `Could not connect account. Please start again.`, check that:

- The key was created in the right environment (a demo key does not work for a real account, and vice versa).
- The key has the Contract permissions and Read-Write access.
- The account has no open positions.

Then send `/connect` again.

### 4. View your accounts: `/accounts`

Lists your connected accounts, the environment of each one, and the strategies it trades. Example:

```
Accounts:
- main (REAL, active)
  Strategies: #1 AI TopLife Sniper
- test (DEMO, active)
  Strategies: none (use /subscribe)
```

### 5. Choose strategies: `/strategies`, `/subscribe`, `/unsubscribe`

> **Important:** a newly connected account **receives no signals**. You must subscribe it to at least one strategy before the bot trades on it.

**List the strategies:** `/strategies`

```
Strategies:
1. AI TopLife Sniper ✅
2. AITL EVEREX KZ
```

A ✅ means at least one of your accounts trades that strategy. Use `/accounts` to see which ones.

**Subscribe:**

| Command | Meaning |
|---|---|
| `/subscribe 1` | All your accounts trade strategy #1 |
| `/subscribe 1,2,3` | All your accounts trade strategies #1, #2 and #3 |
| `/subscribe all` | All your accounts trade every current strategy |
| `/subscribe test 2` | Only the account `test` trades strategy #2 |

**Unsubscribe:** works the same way, with `/unsubscribe`:

| Command | Meaning |
|---|---|
| `/unsubscribe 2` | All your accounts stop trading strategy #2 |
| `/unsubscribe all` | All your accounts stop receiving any signal |
| `/unsubscribe main 1` | Only the account `main` stops trading strategy #1 |

Notes:

- Without an account name, the command applies to **all** your accounts.
- `/subscribe all` only subscribes to the strategies that **exist** when you send it. You must subscribe to strategies added later yourself.

### 6. Disconnect an account: `/disconnect`

`/disconnect test` disconnects the account `test`. The bot stops opening new trades on it.

> Disconnecting **does not close open positions**, and their TP/SL orders stay on the exchange. Handle them on Bybit yourself if needed.

### 7. Notifications

| Notification | When |
|---|---|
| 📩 **Signal Received for &lt;account&gt;** | A new signal arrived for the account. Shows the market, direction, entry price, SL, TP and strategy |
| **Order placed for &lt;account&gt;** | The trade was opened. Shows the quantity and the TP/SL that were placed |
| ❌ **Error message** | The trade could not be opened. Shows the reason (for example insufficient balance, or the position limit was reached) |
| 🟢 **Take Profit** / 🔴 **Stop Loss** | Price reached a TP or the SL and the order filled |

Demo account names in notifications carry a `[DEMO]` tag. Real-money accounts have no tag.

### 8. How the bot trades

- **Position size** is based on the risk percentage sent with the signal:
  `quantity = available balance × risk % ÷ distance from entry price to SL`.
  If the price hits the SL, you lose roughly that risk percentage (before fees and slippage).
- The **Stop Loss** is a *stop* order triggered by the **Mark price**. When triggered, it closes the position with a market order.
- Each **Take Profit** is a *limit* order resting on the exchange. If a signal has several TP levels, each level closes part of the position.
- When the SL triggers, the bot cancels the remaining TP orders. When the last TP fills, the bot cancels the SL.
- **At most 10 open positions per market at a time.** Bybit allows only 10 stop orders per market. Once 10 are open, new signals for that market are **skipped** and you get a notification. The bot never opens a trade it cannot protect with an SL.
- In the rare case where a trade opens but the SL cannot be placed, the bot **closes** the new position immediately. If that close also fails, the bot reports `The position is UNPROTECTED: close it manually`. **Close the position on Bybit right away.**

### 9. Safety tips

- Try the bot on a **DEMO** account before connecting a real one.
- Do not edit or cancel the TP/SL orders the bot placed on the exchange. The bot will lose track of them.
- Avoid trading manually on the same account and market as the bot.
- Never share your API key with anyone, admins included. Only send it in the `/connect` flow.

---

## Part 2: For admins

Admins can use every user command, plus the strategy management commands. In their private chat with the bot, admins also see `/add_strategy` and `/remove_strategy` in the `/` menu. These appear after the admin sends the bot any command.

### 1. Authorize users and admins

These lists are configured on the server in the `.env` file, **not** with Telegram commands:

```
TELEGRAM_ALLOWED_USER_NAMES=user1,user2      # allowed users (without @)
TELEGRAM_ADMIN_USER_NAMES=admin1             # admins (automatically allowed as users)
```

After editing `.env`, **restart the bot** for the change to take effect.

### 2. Register a strategy: `/add_strategy`

```
/add_strategy AI TopLife Sniper
```

The bot replies: `Strategy #1 "AI TopLife Sniper" registered.` Users can now subscribe to it with `/subscribe 1`.

**The strategy name must match the `strategy` field in the TradingView alert.** The match ignores letter case and extra spaces. For example, the alert sends:

```json
{ "strategy": "AI TopLife Sniper", ... }
```

Rules:

- An alert whose strategy is **not registered**, or that has no `strategy` field, is **rejected**. No account trades it.
- An alert for a registered strategy is traded only on accounts **subscribed** to that strategy.
- Names can be up to 64 characters. Adding a name that already exists returns the existing id instead of creating a new strategy.

### 3. Remove a strategy: `/remove_strategy`

```
/remove_strategy 2
```

This removes strategy #2 **and every user subscription** to it. From then on, alerts for this strategy are rejected.

Open positions and TP/SL orders already on the exchange are **not affected**.

### 4. Checklist for adding a new indicator

1. Set the `"strategy"` field in the TradingView alert, for example `"strategy": "AITL EVEREX KZ"`.
2. Register it with the bot: `/add_strategy AITL EVEREX KZ`. The bot returns its id, for example `#2`.
3. Tell users the new id so they can `/subscribe 2`.
4. Watch the notifications for the first signal to make sure the trade opens correctly.

---

## FAQ

**A signal arrived but my account did not trade. Why?**
Check, in order:
1. Send `/accounts` and check that the account is `active` and subscribed to the right strategy.
2. Ask an admin whether that strategy is registered with the bot.
3. Read the error message the bot sent. Common reasons: insufficient balance, or the market already has 10 open positions.

**How do I know whether I am trading real money or demo?**
Send `/accounts`. Each account is labeled `REAL` or `DEMO`.

**How do I change my API key?**
Send `/disconnect <name>`, then `/connect` again with the new key. **Remember to `/subscribe` again**, because a reconnected account starts with no strategies.

**The bot says "Unknown strategy ID".**
The id you typed does not exist. Send `/strategies` to see the current ids.
