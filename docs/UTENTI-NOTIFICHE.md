# Utenti e notifiche

## Profili

| | Operatore | Amministratore |
|---|---|---|
| Prenotazioni: vedere, creare, modificare, annullare, eliminare | sì | sì |
| Promemoria ai clienti e messaggi da verificare | sì | sì |
| Proprie notifiche e password | sì | sì |
| Tavoli | no | sì |
| Utenti | no | sì |
| Impostazioni | no | sì |

I permessi sono controllati dal server, non solo nascosti nell'interfaccia.

## Primo avvio e aggiornamento

Se non esistono utenti, l'app crea un amministratore con `ADMIN_USER` e `ADMIN_PASSWORD`. Chi aggiorna dalla versione con login condiviso **entra quindi con le stesse credenziali**, ma tutti devono rifare l'accesso una volta. Se quella password ha meno di 10 caratteri, l'app chiede di cambiarla.

Da quel momento le due variabili non hanno più effetto: la password si cambia dall'app. Se era condivisa con lo staff, cambiala subito dopo aver creato gli utenti.

## Gestione

- **Utenti → Nuovo utente:** comunica all'interessato la password provvisoria; al primo accesso ne sceglie una sua.
- **Disattivazione:** ha effetto immediato su sessioni e notifiche. Gli utenti non si eliminano, così resta leggibile chi ha inserito una prenotazione.
- Deve restare almeno un amministratore attivo.
- Su ogni prenotazione compare chi l'ha inserita e chi l'ha modificata per ultimo.
- **Password amministratore persa:** `docker compose exec app node scripts/users.js reset <utente>` (su Azure con `az containerapp exec`).

## Notifiche push

Ognuno le attiva da **Profilo**, su ogni dispositivo che usa, e sceglie gli eventi: nuove prenotazioni, modifiche, disdette, conferme dei clienti, messaggi da verificare. Chi esegue un'operazione dalla dashboard non riceve l'avviso relativo.

- **Android e PC:** Chrome, Edge o Firefox.
- **iPhone e iPad:** iOS 16.4 o successivo, con l'app aggiunta alla schermata Home e aperta dall'icona.
- Serve HTTPS. Il server deve poter raggiungere in uscita i servizi push di Google, Mozilla, Apple e Microsoft.
- Non servono account o chiavi esterne: le chiavi VAPID vengono generate al primo utilizzo e salvate nel database. Se il database viene ricreato, le notifiche vanno riattivate sui dispositivi.
- Il contenuto è cifrato fino al dispositivo, ma si legge a schermo bloccato: da **Impostazioni** si può nascondere il nome del cliente.
- Se una notifica non viene consegnata entro 4 ore (telefono spento), viene scartata.
