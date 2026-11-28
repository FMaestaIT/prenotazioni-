# Prenotazioni ristorante via WhatsApp

Web app per gestire le prenotazioni dei tavoli. Lo staff riceve le prenotazioni per telefono e le scrive in un gruppo WhatsApp con un formato fisso ([FORMATO.md](FORMATO.md)). L'app legge i messaggi tramite la **WhatsApp Cloud API**, registra le prenotazioni, assegna un tavolo e risponde nel gruppo con una conferma.

```
Staff ──► Gruppo WhatsApp ──► Meta Cloud API ──webhook──► App (container) ──► PostgreSQL
                ▲                                              │
                └──────────── conferma / errore ◄──────────────┘
                                                               └──► Dashboard web
```

## Funzionalità

- Comandi `PRENOTAZIONE`, `MODIFICA n`, `ANNULLA n`. Gli altri messaggi del gruppo vengono ignorati e non vengono salvati.
- Assegnazione automatica del tavolo libero più piccolo adatto al gruppo, con controllo delle sovrapposizioni (`SLOT_MINUTES`, default 120)
- Risposta nel gruppo con numero della prenotazione e tavolo, oppure con l'errore da correggere
- Dashboard installabile su Android come app (PWA): vista giorno, coperti, prenotazioni senza tavolo, modifica, annullamento ed eliminazione, stato arrivata/non presentata, gestione tavoli
- Coda **Da verificare** per i messaggi non interpretati, da cui creare la prenotazione a mano
- Webhook con verifica della firma `X-Hub-Signature-256` e deduplica dei messaggi reinviati da Meta

## ⚠️ Requisiti WhatsApp: da verificare prima di tutto

La **Groups API** di Meta ha due vincoli:

1. **Il numero deve essere un Official Business Account (OBA)**, cioè con la spunta verificata, e deve essere usato con la **Cloud API**. Un numero usato solo nell'app WhatsApp Business non basta.
2. **Il gruppo va creato tramite API** dal numero Business (`scripts/groups.js`). Lo staff entra con il link di invito. Non è possibile collegare il gruppo che usate oggi.

I messaggi di gruppo hanno inoltre un costo per messaggio. Per ridurlo potete disattivare le risposte con `WA_REPLY=false`.

**Alternativa senza OBA (già supportata):** lo staff scrive le prenotazioni in chat privata al numero Business, invece che in un gruppo. Basta elencare i numeri dello staff in `WA_STAFF_NUMBERS`. Webhook, formato e dashboard restano identici, e le due modalità possono convivere.

Guida completa all'integrazione: [docs/INTEGRAZIONE-WHATSAPP.md](docs/INTEGRAZIONE-WHATSAPP.md)

## Avvio in locale

```bash
cp .env.example .env        # imposta almeno ADMIN_PASSWORD
docker compose up --build
```

Apri http://localhost:8080, accedi con `ADMIN_USER` e `ADMIN_PASSWORD`, poi aggiungi i tavoli nella scheda **Tavoli**.

Test del parser: `npm install && npm test`

## App Android per il personale

La dashboard è una **PWA** (Progressive Web App): si installa su Android come un'app, con icona e schermo intero, senza passare dal Play Store.

1. Sul telefono apri l'indirizzo della dashboard con **Chrome** e accedi.
2. Menu ⋮ → **Installa app** (o **Aggiungi a schermata Home**).
3. L'app compare tra le altre app con il nome *Prenotazioni*.

Dall'app il personale vede le prenotazioni per giorno, le modifica (dati, tavolo, stato) e le elimina. **Annullata** serve per le disdette e resta visibile nello storico; **Elimina** cancella definitivamente, per errori di inserimento o doppioni.

Note:
- Serve HTTPS (su Azure Container Apps è già attivo); in locale funziona solo su `localhost`.
- Manifest, icone e service worker sono serviti senza password perché il browser li scarica durante l'installazione; non contengono dati. Interfaccia e API restano protette.
- Il service worker non salva mai i dati delle prenotazioni: senza rete l'app si apre ma mostra un avviso.
- Se in futuro servisse la pubblicazione sul Play Store, la stessa PWA si può impacchettare come Trusted Web Activity (es. con Bubblewrap), senza riscrivere l'interfaccia.

## Configurazione Meta (WhatsApp Cloud API)

1. Su [Meta for Developers](https://developers.facebook.com/) crea un'app di tipo Business e aggiungi il prodotto WhatsApp, collegato al tuo WhatsApp Business Account.
2. Genera un **token permanente** con un System User che abbia il permesso `whatsapp_business_messaging`, e annota il **Phone Number ID**.
3. In **WhatsApp > Configurazione** imposta:
   - *Callback URL:* `https://<tuo-host>/webhook`
   - *Verify token:* lo stesso valore di `WA_VERIFY_TOKEN`
   - Campi sottoscritti: `messages`, più `group_lifecycle_update`, `group_participants_update`, `group_settings_update` e `group_status_update` per i gruppi
4. Copia la **chiave segreta dell'app** in `WA_APP_SECRET`. Senza questa chiave la firma dei webhook non viene verificata, quindi va sempre impostata in produzione.
5. Crea il gruppo:
   ```bash
   docker compose exec app node scripts/groups.js create "Prenotazioni Ristorante"
   ```
   Nei log dell'app compare `group_lifecycle_update` con `group_id` e `invite_link`. Metti il `group_id` in `WA_GROUP_IDS`, riavvia e condividi il link con lo staff.
   Se un gruppo non configurato scrive all'app, il suo `group_id` compare comunque nei log.

## Deploy su Azure Container Apps

```bash
RG=rg-prenotazioni; LOC=italynorth; ACR=acrprenotazioni$RANDOM
az group create -n $RG -l $LOC

# PostgreSQL Flexible Server
az postgres flexible-server create -g $RG -n pg-prenotazioni -l $LOC \
  --tier Burstable --sku-name Standard_B1ms --version 16 \
  --admin-user pgadmin --admin-password '<password>' --public-access 0.0.0.0
az postgres flexible-server db create -g $RG -s pg-prenotazioni -d prenotazioni

# Immagine
az acr create -g $RG -n $ACR --sku Basic --admin-enabled true
az acr build -r $ACR -t prenotazioni:1 .

# Container App
az containerapp env create -g $RG -n cae-prenotazioni -l $LOC
az containerapp create -g $RG -n prenotazioni --environment cae-prenotazioni \
  --image $ACR.azurecr.io/prenotazioni:1 --registry-server $ACR.azurecr.io \
  --ingress external --target-port 8080 --min-replicas 1 --max-replicas 1 \
  --secrets db-url='postgres://pgadmin:<password>@pg-prenotazioni.postgres.database.azure.com:5432/prenotazioni' \
            admin-pw='<password-dashboard>' wa-token='<token>' wa-secret='<app-secret>' wa-verify='<verify-token>' \
  --env-vars DATABASE_URL=secretref:db-url DATABASE_SSL=true ADMIN_PASSWORD=secretref:admin-pw \
             WA_ACCESS_TOKEN=secretref:wa-token WA_APP_SECRET=secretref:wa-secret WA_VERIFY_TOKEN=secretref:wa-verify \
             WA_PHONE_NUMBER_ID=<id> WA_GROUP_IDS=<group-id>
```

Note:
- `--min-replicas 1`: con scale-to-zero il primo webhook dopo l'inattività può arrivare durante il cold start e Meta lo reinvia in ritardo.
- In produzione conviene usare una managed identity con Key Vault per i segreti, e un accesso privato (VNet) a PostgreSQL invece di `--public-access`.
- L'immagine è un normale container Node 22 con PostgreSQL esterno, quindi funziona uguale su altre piattaforme (Kubernetes, Cloud Run, una VM con Docker).

## Variabili d'ambiente

| Variabile | Descrizione |
|---|---|
| `DATABASE_URL`, `DATABASE_SSL` | Connessione PostgreSQL (`DATABASE_SSL=true` per Azure) |
| `ADMIN_USER`, `ADMIN_PASSWORD` | Accesso alla dashboard (Basic Auth) |
| `TZ_RISTORANTE` | Fuso orario per "oggi" e "domani" (default `Europe/Rome`) |
| `SLOT_MINUTES` | Minuti di occupazione di un tavolo (default 120) |
| `WA_PHONE_NUMBER_ID`, `WA_ACCESS_TOKEN` | Credenziali della Cloud API |
| `WA_APP_SECRET` | Verifica della firma dei webhook |
| `WA_VERIFY_TOKEN` | Token di verifica dell'endpoint |
| `WA_GROUP_IDS` | Gruppi abilitati (separati da virgola) |
| `WA_STAFF_NUMBERS` | Numeri dello staff abilitati in chat 1:1 |
| `WA_REPLY` | `false` per non rispondere su WhatsApp |
| `WA_GRAPH_VERSION` | Versione della Graph API (default `v24.0`) |

## Struttura

```
src/server.js        API REST, autenticazione, avvio e migrazione del DB
src/whatsapp.js      webhook Meta, verifica firma, elaborazione comandi, risposte
src/parser.js        lettura del formato fisso
src/reservations.js  logica prenotazioni e assegnazione tavoli
src/db.js            schema PostgreSQL
public/              dashboard (HTML/JS senza build)
scripts/groups.js    creazione ed elenco dei gruppi via Groups API
```

## Possibili evoluzioni

- Login con Entra ID (Easy Auth di Container Apps) al posto della Basic Auth
- Piantina della sala con trascinamento dei tavoli
- Turni e orari di apertura, con blocco delle prenotazioni a ristorante chiuso
- Promemoria al cliente via template WhatsApp il giorno prima
- Parsing con LLM come fallback per i messaggi in testo libero
