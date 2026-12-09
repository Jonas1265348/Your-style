# your-style.de (unabhängig von Lovable)

Neu aufgebaute Version im bisherigen Design, mit eigenem Backend.

## Starten
1. `npm install`
2. `.env.example` nach `.env` kopieren und `OPENAI_API_KEY` eintragen
3. `node --env-file=.env server.js` (Node 20+) und http://localhost:3000 öffnen

## Veröffentlichen
Auf einem Node-Host (z. B. Render, Railway, Fly.io): Startbefehl `npm start`,
Umgebungsvariable `OPENAI_API_KEY` im Dashboard setzen. Der Schlüssel liegt nur im Backend.

## Kosten sparen
Identische Anfragen werden zwischengespeichert, Bilder werden in niedriger Qualität erzeugt
(`IMAGE_QUALITY`), und pro Minute sind 20 Anfragen je Nutzer erlaubt.
