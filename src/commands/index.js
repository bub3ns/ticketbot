'use strict';

const setup = require('./setup');
const panel = require('./panel');
const prowizje = require('./prowizje');
const newseller = require('./newseller');
const seller = require('./seller');
const ticket = require('./ticket');
const calculator = require('./calculator');
const help = require('./help');

// Uporządkowany zestaw 8 komend slash:
// 1. /setup      — budowanie serwera od zera (/setup all), ikony (/setup icons), konfiguracja, podgląd
// 2. /panel      — wysyłanie paneli (Stwórz Ticket, Lista Prowizji, Kalkulator)
// 3. /prowizje   — zarządzanie prowizjami i kursami w prowizje.json na żywo
// 4. /newseller  — rejestracja realizatora (adres LTC + limit + automatyczne nadanie ról)
// 5. /seller     — profil, lista, usuwanie realizatorów oraz statystyki
// 6. /ticket     — zarządzanie kanałem ticketa, transkrypty i czarna lista
// 7. /kalkulator — kalkulator prowizji dla użytkowników
// 8. /help       — lista wszystkich komend oraz szczegółowy opis ich parametrów
const commandsList = [setup, panel, prowizje, newseller, seller, ticket, calculator, help];
const commandsMap = new Map(commandsList.map((cmd) => [cmd.data.name, cmd]));

module.exports = { commandsList, commandsMap };
