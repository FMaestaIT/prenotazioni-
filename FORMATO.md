# Come scrivere le prenotazioni nel gruppo WhatsApp

Solo i messaggi che **iniziano** con una parola chiave vengono letti. Tutto il resto del gruppo viene ignorato, quindi potete continuare a scrivervi normalmente.

Ogni campo va su una riga, nella forma `Campo: valore`. Maiuscole, accenti e grassetto non contano.

## Nuova prenotazione

```
PRENOTAZIONE
Nome: Rossi
Data: 29/11
Ora: 20:30
Persone: 4
Tel: 333 1234567
Note: seggiolone, allergia noci
```

- **Obbligatori:** Nome, Data, Ora, Persone
- **Facoltativi:** Tel, Note, Tavolo (per scegliere un tavolo preciso, es. `Tavolo: T5`), Promemoria (`Promemoria: no` per non inviare il promemoria WhatsApp al cliente)
- **Data:** `29/11`, `29/11/2026`, `oggi`, `stasera`, `domani`, `dopodomani`, oppure un giorno della settimana (`sabato` = il prossimo sabato, oggi incluso). Se manca l'anno e la data è già passata, vale per l'anno prossimo.
- **Ora:** `20:30`, `20.30` oppure `20`
- Al posto di `PRENOTAZIONE` va bene anche `PREN`

Il sistema risponde nel gruppo con il **numero della prenotazione** (es. `#12`) e il tavolo assegnato.

## Modificare

Scrivete il numero e solo i campi da cambiare:

```
MODIFICA 12
Ora: 21:00
Persone: 6
```

Se il tavolo non va più bene, ne viene assegnato un altro.

## Annullare

```
ANNULLA 12 ha chiamato per disdire
```

Il motivo dopo il numero è facoltativo.

## Se qualcosa non va

Se manca un campo o un valore non è valido, il sistema risponde con ⚠️ e la spiegazione. Correggete e rimandate il messaggio intero. Il messaggio finisce anche nella sezione **Da verificare** della dashboard.
