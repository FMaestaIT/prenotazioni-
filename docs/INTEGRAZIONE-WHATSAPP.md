# Integrazione WhatsApp – App prenotazioni ristorante

Aggiornato al 28/11/2026

## Panoramica

L'app non legge WhatsApp da sola: è Meta che le invia ogni messaggio del gruppo tramite un **webhook** HTTPS, usando la WhatsApp Cloud API e la sua estensione Groups API. L'app risponde nel gruppo tramite la stessa API.

```mermaid
flowchart LR
    S[Staff<br/>al telefono] --> G[Gruppo WhatsApp<br/>formato fisso]
    G --> M[Meta<br/>Cloud + Groups API]
    M -- webhook firmato --> A[App prenotazioni<br/>Container App]
    A -. conferma o errore .-> M
    M -. risposta .-> G
    A --> D[(PostgreSQL<br/>dati prenotazioni)]
    A --> W[Dashboard web<br/>vista giorno, tavoli]
```

Il flusso, per ogni messaggio:

1. Un membro dello staff scrive la prenotazione nel gruppo, usando il formato fisso (`PRENOTAZIONE`, `MODIFICA n`, `ANNULLA n`; vedi [FORMATO.md](../FORMATO.md)).
2. Meta invia il messaggio in POST a `https://<host>/webhook`, firmato con la chiave segreta dell'app.
3. L'app verifica la firma, controlla che il gruppo sia tra quelli abilitati e scarta i messaggi che non iniziano con una parola chiave.
4. Il parser estrae i campi. L'app crea, modifica o annulla la prenotazione e assegna un tavolo.
5. L'app risponde nel gruppo con la conferma, oppure con l'errore da correggere. I messaggi non interpretati finiscono nella coda **Da verificare** della dashboard.

Non servono librerie non ufficiali: tutto passa dalle API di Meta, quindi il numero non rischia il blocco.

## Prerequisiti

Il vincolo principale: per usare i gruppi il numero deve essere un **Official Business Account (OBA)**, con la spunta verificata. Senza OBA si usa la modalità in chat 1:1 descritta più avanti.

| Requisito | Dettaglio | Dove si gestisce |
| --- | --- | --- |
| Account Meta Business verificato | Il portfolio aziendale con la verifica dell'azienda completata | Meta Business Suite → Centro sicurezza |
| Numero sulla Cloud API | Il numero Business deve essere registrato sulla WhatsApp Cloud API. Un numero usato solo nell'app WhatsApp Business non basta | WhatsApp Manager |
| Official Business Account | Obbligatorio solo per la Groups API | WhatsApp Manager → profilo del numero |
| App Meta di tipo Business | Con il prodotto WhatsApp aggiunto | [developers.facebook.com](https://developers.facebook.com/) |
| URL pubblico HTTPS | L'indirizzo della Container App, raggiungibile da Internet con un certificato valido | Ingress di Azure Container Apps |
| Metodo di pagamento | I messaggi inviati nei gruppi sono a pagamento | WhatsApp Manager → Impostazioni di pagamento |

Se oggi il numero è usato nell'app WhatsApp Business sul telefono, verifica prima se il passaggio alla Cloud API è compatibile con il vostro uso quotidiano del numero.

## Configurazione dell'app Meta

Alla fine di questa fase avrai tre valori: **Phone Number ID**, **token di accesso permanente** e **chiave segreta dell'app**.

1. Su [developers.facebook.com](https://developers.facebook.com/) crea un'app di tipo **Business** e collegala al portfolio aziendale del ristorante.
2. Aggiungi il prodotto **WhatsApp** e collega il WhatsApp Business Account che contiene il numero.
3. In **WhatsApp → Configurazione API** annota il **Phone Number ID** del numero. È un identificativo numerico, diverso dal numero di telefono.
4. Crea il token permanente. Il token temporaneo mostrato nella pagina scade in 24 ore.
    1. In Meta Business Suite apri **Impostazioni → Utenti → Utenti di sistema** e crea un utente di sistema con ruolo Admin.
    2. Assegnagli come risorse l'app e il WhatsApp Business Account, con controllo completo.
    3. Genera un token per l'app, senza scadenza, con i permessi `whatsapp_business_messaging` e `whatsapp_business_management`.
5. In **Impostazioni app → Di base** copia la **Chiave segreta dell'app**. Serve all'app per verificare che i webhook arrivino davvero da Meta.
6. Porta l'app in modalità **Live**. In modalità sviluppo i webhook arrivano solo per i numeri di test.

Token e chiave segreta vanno trattati come password: solo come secret del container, mai nel repository.

## Configurazione del webhook

Il webhook è l'indirizzo dell'app a cui Meta invia i messaggi: `https://<host>/webhook`. L'app deve essere già in esecuzione con `WA_VERIFY_TOKEN` e `WA_APP_SECRET` impostati.

1. In **WhatsApp → Configurazione**, sezione Webhook, clicca **Modifica**.
2. Inserisci:
    - *URL di callback*: `https://<host>/webhook`
    - *Token di verifica*: lo stesso valore di `WA_VERIFY_TOKEN`, una stringa casuale scelta da te
3. Conferma. Meta invia una richiesta GET con `hub.mode=subscribe`, `hub.verify_token` e `hub.challenge`: l'app risponde con il challenge solo se il token coincide.
4. Nella lista dei campi, sottoscrivi:

| Campo | Serve per |
| --- | --- |
| `messages` | Ricevere i messaggi del gruppo e delle chat 1:1 |
| `group_lifecycle_update` | Ricevere `group_id` e link di invito dopo la creazione del gruppo |
| `group_participants_update` | Sapere quando lo staff entra o esce dal gruppo |
| `group_settings_update` | Modifiche a nome, descrizione e impostazioni del gruppo |
| `group_status_update` | Stato del gruppo |

**Verifica della firma.** Ogni POST di Meta contiene l'header `X-Hub-Signature-256`, cioè l'HMAC-SHA256 del body calcolato con la chiave segreta dell'app. L'app lo ricalcola e scarta con `401` le richieste che non coincidono. Se `WA_APP_SECRET` è vuoto il controllo è disattivato, cosa accettabile solo in locale.

**Risposta rapida.** L'app risponde subito `200` ed elabora il messaggio dopo. Se Meta non riceve il `200` in tempo, reinvia il webhook: l'app riconosce i duplicati dall'ID del messaggio (`wamid`) e non li registra due volte.

## Creazione del gruppo e invito dello staff

Il gruppo va creato dal numero Business tramite API: non è possibile collegare il gruppo WhatsApp che usate oggi.

**1. Crea il gruppo** con lo script incluso nel progetto:

```bash
# in locale
docker compose exec app node scripts/groups.js create "Prenotazioni Ristorante"

# su Azure Container Apps
az containerapp exec -g rg-prenotazioni -n prenotazioni \
  --command "node scripts/groups.js create 'Prenotazioni Ristorante'"
```

Lo script chiama `POST /<versione>/<PHONE_NUMBER_ID>/groups` con `subject`, `description` e `join_approval_mode: approval_required`. Meta risponde con un `request_id`: la creazione è asincrona.

**2. Recupera `group_id` e link di invito** dai log dell'app, nella riga `group_lifecycle_update`:

```bash
az containerapp logs show -g rg-prenotazioni -n prenotazioni --follow
```

**3. Abilita il gruppo:** inserisci il `group_id` in `WA_GROUP_IDS` e riavvia l'app, o crea una nuova revisione.

**4. Invita lo staff** condividendo il link. Con `approval_required` ogni richiesta di ingresso va approvata.

Per elencare i gruppi del numero: `node scripts/groups.js list`. Se un gruppo non abilitato scrive all'app, il suo `group_id` compare nei log con l'indicazione di aggiungerlo a `WA_GROUP_IDS`.

## Variabili d'ambiente

L'integrazione con WhatsApp si configura solo con variabili d'ambiente: in locale nel file `.env` letto da docker-compose, su Azure come secret ed env var della Container App.

| Variabile | Valore | Secret |
| --- | --- | --- |
| `WA_PHONE_NUMBER_ID` | Phone Number ID dalla Configurazione API | No |
| `WA_ACCESS_TOKEN` | Token permanente dell'utente di sistema | Sì |
| `WA_APP_SECRET` | Chiave segreta dell'app Meta | Sì |
| `WA_VERIFY_TOKEN` | Stringa casuale, uguale a quella inserita su Meta | Sì |
| `WA_GROUP_IDS` | Uno o più `group_id` separati da virgola | No |
| `WA_STAFF_NUMBERS` | Numeri abilitati in chat 1:1, in formato internazionale senza `+` (es. `393331234567`) | No |
| `WA_REPLY` | `true` per rispondere con conferme ed errori, `false` per restare in silenzio | No |
| `WA_GRAPH_VERSION` | Versione della Graph API, default `v24.0` | No |

Su Azure Container Apps, per aggiornare i valori dopo il primo deploy:

```bash
az containerapp secret set -g rg-prenotazioni -n prenotazioni \
  --secrets wa-token='<token>' wa-secret='<app-secret>' wa-verify='<verify-token>'

az containerapp update -g rg-prenotazioni -n prenotazioni \
  --set-env-vars WA_ACCESS_TOKEN=secretref:wa-token WA_APP_SECRET=secretref:wa-secret \
                 WA_VERIFY_TOKEN=secretref:wa-verify WA_PHONE_NUMBER_ID=<id> WA_GROUP_IDS=<group-id>
```

In produzione i secret possono stare in Key Vault, letti dalla Container App con una managed identity.

## Modalità alternativa senza OBA: chat 1:1

Se il numero non ha la spunta verificata, lo staff può scrivere le prenotazioni in chat privata al numero Business invece che in un gruppo. Questa modalità usa la normale Cloud API e non richiede l'OBA.

- Webhook, formato dei messaggi e dashboard restano identici. Il campo `group_id` è assente e l'app risponde in chat privata.
- Si abilitano i numeri dello staff con `WA_STAFF_NUMBERS`. I messaggi di altri numeri vengono ignorati e solo annotati nei log.
- Si sottoscrive solo il campo `messages`, e `WA_GROUP_IDS` resta vuoto.
- Le due modalità possono convivere: si può partire in 1:1 e passare al gruppo quando l'OBA viene approvato.

Le risposte dell'app rientrano nella finestra di 24 ore aperta dal messaggio dello staff. I promemoria ai clienti usano invece un template approvato da Meta: vedi [PROMEMORIA.md](PROMEMORIA.md).

## Test end-to-end

L'integrazione funziona quando un messaggio di prova scritto nel gruppo compare nella dashboard e il gruppo riceve la conferma.

- [ ] `GET https://<host>/healthz` risponde `{"ok":true}`
- [ ] Il salvataggio del webhook su Meta riesce: la verifica del token è andata a buon fine
- [ ] Su Meta, il pulsante **Test** accanto al campo `messages` produce una richiesta che compare nei log dell'app, senza `firma non valida`
- [ ] Dalla dashboard, nella scheda **Tavoli**, risulta almeno un tavolo
- [ ] Un messaggio normale nel gruppo (es. "ciao") viene ignorato e non riceve risposta
- [ ] Una prenotazione di prova (vedi sotto) viene registrata e confermata nel gruppo con il numero `#n`
- [ ] Un messaggio con un campo mancante riceve la risposta con ⚠️ e compare in **Da verificare**
- [ ] `MODIFICA n` e `ANNULLA n` aggiornano la prenotazione di prova

Messaggio di prova:

```
PRENOTAZIONE
Nome: Test
Data: domani
Ora: 20:00
Persone: 2
```

Per provare l'app senza passare da Meta, si può inviare un webhook firmato con `curl`, usando la stessa `WA_APP_SECRET`:

```bash
BODY='{"object":"whatsapp_business_account","entry":[{"id":"1","changes":[{"field":"messages","value":{"contacts":[{"profile":{"name":"Test"},"wa_id":"393331234567"}],"messages":[{"from":"393331234567","group_id":"<group-id>","id":"wamid.test1","timestamp":"1","type":"text","text":{"body":"PREN\nNome: Test\nData: domani\nOra: 20\nPersone: 2"}}]}}]}]}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$WA_APP_SECRET" | awk '{print $2}')
curl -i -H 'Content-Type: application/json' -H "X-Hub-Signature-256: sha256=$SIG" \
  -d "$BODY" https://<host>/webhook
```

## Costi, limiti e sicurezza

**Costi.** La Groups API ha un prezzo per messaggio, e ogni risposta dell'app nel gruppo è un messaggio inviato. Per azzerare le risposte basta `WA_REPLY=false`: le prenotazioni vengono registrate comunque e gli errori restano visibili in **Da verificare**. Le tariffe aggiornate sono nella [pagina prezzi della Groups API](https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/pricing).

**Limiti della Groups API.**

- Il gruppo deve essere creato dal numero Business; i gruppi esistenti non si possono collegare.
- Non sono supportati, tra gli altri, messaggi interattivi, messaggi effimeri e visualizzazione singola, chiamate, modifica ed eliminazione dei messaggi.
- L'app legge solo i messaggi di testo: foto, vocali e documenti vengono ignorati.

**Sicurezza.**

- Webhook accettati solo con firma `X-Hub-Signature-256` valida.
- Comandi accettati solo dai gruppi in `WA_GROUP_IDS` e dai numeri in `WA_STAFF_NUMBERS`.
- Vengono salvati solo i messaggi che iniziano con una parola chiave: le conversazioni normali del gruppo non lasciano traccia nel database.
- Le prenotazioni contengono nome e telefono dei clienti: sono dati personali soggetti al GDPR. Vanno previsti un periodo di conservazione e l'informativa.
- La dashboard è protetta da una pagina di login con sessione firmata; `/webhook` e `/healthz` restano pubblici, come richiesto da Meta e dalle sonde di Container Apps.
- `--min-replicas 1` sulla Container App evita che i webhook arrivino durante un cold start.

## Risoluzione dei problemi

| Sintomo | Causa probabile | Soluzione |
| --- | --- | --- |
| Meta non salva il webhook | `WA_VERIFY_TOKEN` diverso, app non raggiungibile o certificato non valido | Controlla che `https://<host>/webhook?hub.mode=subscribe&hub.verify_token=<token>&hub.challenge=1` restituisca `1` |
| Nei log compare `firma non valida` | `WA_APP_SECRET` sbagliata o di un'altra app | Copia di nuovo la chiave da Impostazioni app → Di base |
| Nessun webhook in arrivo | Campo `messages` non sottoscritto, app in modalità sviluppo, o app non iscritta al WhatsApp Business Account | Sottoscrivi il campo, porta l'app in Live, verifica l'iscrizione al WABA |
| `messaggio da gruppo non configurato` nei log | Il `group_id` non è in `WA_GROUP_IDS` | Copia il `group_id` dal log nella variabile e riavvia |
| `numero non abilitato` nei log | Chat 1:1 da un numero non in `WA_STAFF_NUMBERS` | Aggiungi il numero in formato internazionale senza `+` |
| Prenotazione registrata ma nessuna risposta nel gruppo | `WA_REPLY=false`, token scaduto o senza permessi, metodo di pagamento mancante | Controlla nei log la riga `invio fallito` con il codice d'errore di Meta |
| La creazione del gruppo fallisce | Numero non OBA o non sulla Cloud API | Verifica i prerequisiti, oppure usa la modalità 1:1 |
| Prenotazioni create con tavolo "da assegnare" | Nessun tavolo libero adatto, o tavoli non ancora inseriti | Aggiungi i tavoli in dashboard o assegnali a mano |
