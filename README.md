# Verifizierte Link-Seite

**Was es macht**
- `/` – Besucher geben Kennzeichen, Autobild und Instagram-Namen ein. Nach deiner Freigabe sehen sie „SOON“ + Timer. Wenn der Timer abläuft, erscheint der Link-Button.
- `/admin` – Du loggst dich mit Passwort ein, prüfst Anfragen (Freigeben / Ablehnen / Widerrufen / Löschen) und stellst Link + Timer ein.
- Der Link wird erst vom Server ausgeliefert, wenn die Person freigegeben ist UND der Timer abgelaufen ist.

## Lokal testen
```
npm install
ADMIN_PASSWORD=meinPasswort npm start
```
Dann http://localhost:3000 (Admin: http://localhost:3000/admin). Unter Windows (PowerShell): `$env:ADMIN_PASSWORD="meinPasswort"; npm start`

## Online stellen – kostenlos (Render Free + Turso)
Die Seite läuft bei Render (gratis), die Daten liegen bei Turso (gratis, bleibt dauerhaft gespeichert).

**1. Turso-Datenbank anlegen**
1. Auf turso.tech registrieren (z. B. mit GitHub) und eine neue Datenbank erstellen (Name `verify`).
2. Die **Database URL** kopieren (beginnt mit `libsql://`).
3. Einen **Token** erzeugen (Create Token) und kopieren.

**2. Render**
1. GitHub-Repository mit diesem Ordner → Render → New → Web Service.
2. Build Command `npm install`, Start Command `npm start`, Plan **Free**.
3. Environment Variables:
   - `ADMIN_PASSWORD` = dein langes Passwort
   - `TURSO_DATABASE_URL` = die libsql://-Adresse
   - `TURSO_AUTH_TOKEN` = der Token
4. Deploy. Fertig – keine Disk nötig.

Hinweis: Bei Render Free schläft die Seite nach 15 Min. ohne Besucher ein, der erste Aufruf danach dauert etwa eine Minute.

## Hinweise
- Nutze ein langes Passwort. Nach 10 Fehlversuchen wird der Login 15 Minuten gesperrt.
- Pro Person sind 5 Anfragen pro Stunde erlaubt (Spam-Schutz).
- Die Bilder enthalten personenbezogene Daten (Kennzeichen). Lösche Einträge, wenn du sie nicht mehr brauchst, und weise Nutzer bei Bedarf auf den Datenschutz hin.

## Neu in dieser Version
- Formular mit Marke/Modell und Pflicht-Zustimmung zur Datenspeicherung.
- Admin: Tabs **Anfragen**, **Kennzeichen** (Liste mit Insta + Auto, CSV-Export), **Galerie** (Marke eingeben → Fotos aller verifizierten Autos), **Einstellungen**.
- Pro Kennzeichen und Instagram-Name nur eine offene/freigegebene Anfrage.
- Automatisches Löschen: abgelehnte nach 14 Tagen, unbearbeitete nach 60 Tagen.

Optionale Variablen in Render (Environment):
- `RETENTION_REJECTED_DAYS`, `RETENTION_PENDING_DAYS` – Aufbewahrungsdauer ändern.
- `PRIVACY_CONTACT` – Kontakt (z. B. deine E-Mail oder Insta), wird im Zustimmungstext für Löschwünsche angezeigt.

## Weitere Neuerungen
- Dunkles „Darkweb“-Design mit Matrix-Hintergrund (`public/bg.js`, Farben in `public/style.css`).
- Sprachen: Deutsch, Englisch, Französisch.
- Hinweis im Formular: Foto mit Zettel (Instagram-Name + Datum).
- Ablehnungsgrund (wird der Person angezeigt) und Sammel-Freigabe/-Ablehnung im Admin.
- Seite wach halten: Kostenloser Monitor (z. B. UptimeRobot) ruft alle 5 Minuten `/healthz` auf.

## Admin-Konten (neu in 1.2)
- Der erste Login legt das Hauptadmin-Konto an: beliebiger Benutzername + `ADMIN_PASSWORD` (Haupt-Passwort).
- Weitere Admins legt der Hauptadmin unter Profil → Admin-Konten an. Sie melden sich mit Benutzername + Haupt-Passwort an und vergeben dann ihr eigenes Passwort.
- Profil: Anzeigename, Namensstil (Normal / Farbe / Galaxy), Profilbild.
- Tab "Online": wer ist gerade online (Admins und Mitglieder).
- Tab "Link-Log": wer hat den Link gesehen, geöffnet, Kopier-Versuche, verschiedene IPs.
- Tab "Mitglieder": Bearbeiten, Sperren, Entfernen.
- Tab "Protokoll": wer hat wann freigegeben, abgelehnt, gesperrt, entfernt oder bearbeitet (180 Tage).
- Neue Startseite mit Kacheln statt Tabs.
- Tab "Spiele": Uno für 2 bis 6 Admins (auch 1 gegen 1), live am Holo-Tisch. Der Spielstand liegt nur im Arbeitsspeicher und ist nach einem Neustart des Servers weg.
- Tab "Blackjack": 1 bis 6 Admins gegen die Bank, mit Chips, Verdoppeln und Blackjack 3 zu 2.

## Sicherheit (1.6)
- Sicherheits-Header für alle Antworten (CSP, Clickjacking-Schutz, HSTS, nosniff), API-Antworten werden nicht zwischengespeichert.
- Login: Sperre nach 8 Fehlversuchen pro Benutzername (15 Min.), Fehlversuche stehen im Protokoll.
- Fotos werden als echte JPEG-Dateien geprüft (Dateikennung), auch Profilbilder.
- Formular: unsichtbares Honigtopf-Feld und Zeit-Token gegen Bots.
- Bestehende Admin-Konten und Anmeldungen bleiben unverändert.
