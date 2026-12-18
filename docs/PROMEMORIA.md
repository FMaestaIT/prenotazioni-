# Promemoria al cliente con richiesta di conferma

L'app invia al cliente un messaggio WhatsApp prima della prenotazione, con due pulsanti: **Confermo** e **Devo disdire**. La risposta aggiorna la prenotazione nella dashboard.

## 1. Creare il template su Meta

WhatsApp permette di scrivere per primi a un cliente solo con un template approvato. In **WhatsApp Manager → Modelli di messaggio** creane uno così:

- **Nome:** `promemoria_prenotazione`
- **Categoria:** Utility
- **Lingua:** Italiano (`it`)
- **Corpo:**

  ```
  Ciao {{1}}, ti ricordiamo la prenotazione da {{2}} per {{3}} alle ore {{4}}, per {{5}} persone. Ci confermi la tua presenza?
  ```

- **Pulsanti, risposta rapida, in questo ordine:** `Confermo`, `Devo disdire`

Le variabili sono: 1 nome, 2 ristorante, 3 data, 4 ora, 5 persone. Il testo si può cambiare, ma devono restare **cinque variabili in quest'ordine e due pulsanti in quest'ordine**: l'app assegna il significato in base alla posizione.

Il webhook deve essere sottoscritto al campo `messages` (lo è già per le prenotazioni).

## 2. Configurare l'app

Nella scheda **Impostazioni** della dashboard inserisci il nome del ristorante, invia una prova al tuo numero e poi attiva i promemoria. Sono spenti finché non li attivi.

| Impostazione | Predefinito |
|---|---|
| Ore di anticipo | 24 |
| Non inviare a meno di (ore) | 2 |
| Fascia oraria di invio | 10:00-21:00 |
| Persone minime | 1 |
| Invio a chi prenota quando l'anticipo è già passato | no |
| Se il cliente disdice | annulla la prenotazione e libera il tavolo |
| Messaggi di risposta, avviso allo staff | modificabili |
| Nome e lingua del template, prefisso predefinito | `promemoria_prenotazione`, `it`, `39` |

Token e chiavi restano nelle variabili d'ambiente.

## Come si comporta

- L'app controlla ogni minuto. Fuori fascia oraria aspetta l'apertura successiva; se nel frattempo si supera il limite minimo, il promemoria non parte.
- Se cambiano data, ora o telefono il promemoria viene azzerato e, se serve, reinviato. I pulsanti del messaggio vecchio non hanno più effetto.
- Oltre ai pulsanti vengono capite risposte brevi come "sì", "confermo", "no". Gli altri testi finiscono in **Da verificare**.
- Chi non risponde resta "in attesa di conferma": la prenotazione non viene annullata.
- Un errore temporaneo di Meta viene ritentato fino a 3 volte. Gli altri errori compaiono sulla prenotazione, da cui si può reinviare a mano.
- Per escludere un cliente togli la spunta nella prenotazione, oppure scrivi `Promemoria: no` nel messaggio WhatsApp.
- L'avviso allo staff è un messaggio libero: in chat privata arriva solo a chi ha scritto al numero Business nelle ultime 24 ore.

## Consenso e costi

- Meta richiede che il cliente abbia accettato di ricevere messaggi WhatsApp. Chiedilo al telefono e aggiorna l'informativa privacy.
- I template sono messaggi a pagamento secondo il listino Meta.
