# Ticket Bot (Discord.js v14 — Exchange & Support)

Bezpieczny, produkcyjny bot ticketowy i kantorowy (Exchange) w JavaScript (**Node.js 24** + **discord.js v14.28** + wbudowane **`node:sqlite`**), z interfejsem **Discord Components V2**, automatycznym budowaniem całego serwera od zera, dynamicznymi prowizjami na żywo oraz zweryfikowanym systemem **Legit Check**.

## Główne funkcje

- **Pełna instalacja serwera jednym kliknięciem (`/setup all`)**:
  - Automatycznie wgrywa 23 customowe ikony z `src/assets` jako emoji serwera.
  - Tworzy role (`Realizator`, `NO LIMIT`, `limit 200`, `limit 100`, `limit 50`, `limit 20`) i zapisuje ich ID w bazie SQLite.
  - Tworzy kategorie i kanały (`ZAUFANIE`, `PROWIZJE`, `TICKET`, 5 progów cenowych `Wymiana`, `Pomoc`, `ADMINISTRACJA/#logi-ticketow`) oraz wysyła gotowe panele.
- **Nowoczesne panele Components V2 (`/panel`)**:
  - **Stwórz Ticket** (`Chciałbym dokonać wymiany.` / `Chciałbym otrzymać pomoc.`) z natywnymi listami rozwijanymi w modalach (`LabelBuilder` + `StringSelectMenuBuilder`).
  - **Lista Prowizji** (14 metod: `BLIK`, `KOD BLIK`, `PSC`, `PSC BEZ PARAGONU`, `MYPSC`, `PAYPAL`, `SKRILL`, `REVOLUT`, `ZEN`, `CRYPTO`, `LTC`, `BTC`, `SOL`, `ETH`).
  - **Kalkulator Prowizji** (`/kalkulator` — podstawowy i odwrócony, obsługa `PLN`, `USD`, `EUR`, precyzyjna arytmetyka w groszach, zawsze 2 miejsca po przecinku).
- **Edycja prowizji na żywo**:
  - Plik [prowizje.json](prowizje.json) przeładowywany automatycznie po zapisie lub przez komendę `/prowizje ustaw|usun|limity|podglad`.
- **Dostęp wg kwoty i losowanie przejęcia**:
  - Kanały nazywane `<ZMetoda>-<NaMetoda>-<kwota>-<id>` (np. `blik-paypal-100pln-1`).
  - Widoczność kanału przydzielana wyłącznie rolom limitowym `>= kwota` (np. `limit 20` nie widzi wymiany `21.00 PLN`).
  - Uczciwe losowanie przejęcia (`crypto.randomInt`), blokada przejmowania własnego ticketa oraz natychmiastowe odcięcie widoczności kanału pozostałym realizatorom po wygraniu losowania.
  - Zarządzanie realizatorami i ich adresami LTC przez `/newseller` oraz `/seller`.
- **Zweryfikowany system Legit Check + Auto-zamykanie**:
  - Przypięta (sticky) wiadomość ze wzorem na `#legit-check`.
  - Dla wymian `<= 20.00 PLN`: opcja `Wystaw automatycznie` (zarządzany webhook jako klient) + auto-zamknięcie ticketa.
  - Dla wymian `> 20.00 PLN`: ścisła weryfikacja ręcznego `+rep` na `#legit-check` + automatyczne odblokowanie pisania klientowi po realizacji i auto-zamknięcie z transkryptem HTML po poprawnym wpisie.

## Komendy Slash

| Komenda | Uprawnienia | Opis |
|---|---|---|
| `/setup` | Admin | `all`, `icons`, `configure`, `view` |
| `/panel` | Admin | Wysyła panel (`ticket`, `prowizje`, `kalkulator`, `legit_check`, `zaufanie`) |
| `/prowizje` | Admin | `ustaw`, `usun`, `limity`, `podglad` |
| `/newseller` | Admin | Rejestruje realizatora (adres LTC + limit PLN) i automatycznie nadaje role |
| `/seller` | Realizator / Admin | `info`, `list`, `stats`, `remove` |
| `/ticket` | Realizator / Admin | `add`, `remove`, `info`, `transcript`, `force-close`, `blacklist-*` |
| `/kalkulator` | Wszyscy | Kalkulator prowizji (`PLN` / `USD` / `EUR`) |
| `/help` | Wszyscy | Lista komend oraz szczegółowy opis parametrów (`/help komenda:<nazwa>`) |

## Zabezpieczenia

- **0 podatności w zależnościach** (`npm audit --audit-level=low` = 0; wbudowane `node:sqlite`).
- **SQL Injection & ACID**: 100% zapytań parametryzowanych (`?`), tryb WAL i transakcje `BEGIN IMMEDIATE`.
- **RBAC, IDOR i anty-eskalacja**: weryfikacja `guildId`, `channelId` i roli `Realizator`/Admin po stronie serwera przy każdej interakcji; blokada przejmowania własnych ticketów; zakaz edycji ticketa po utworzeniu.
- **Anti-Race & Anti-DoS**: asynchroniczne mutexy, ograniczony pamięciowo rate limiter, blokada pojedynczej instancji (`data/bot.lock`), czarna lista i cooldown powiadomień.
- **XSS & Injection**: pełne escapowanie HTML + nagłówek `Content-Security-Policy` w transkryptach, ścisłe `allowedMentions`, walidacja adresów Litecoin i nazw webhooków, automatyczne maskowanie tokenów w logach.

## Instalacja i uruchomienie

```bash
npm install
cp .env.example .env
# Uzupełnij DISCORD_TOKEN oraz CLIENT_ID w pliku .env
npm start
```

> W Discord Developer Portal (zakładka **Bot**) włącz **Message Content Intent** (wymagany do weryfikacji wzorów na `#legit-check` i pełnych transkryptów HTML).

## Testy

```bash
npm test
npm run audit:check
```
