'use strict';

// Invio di messaggi tramite la WhatsApp Cloud API.

const config = require('./config');

class SendError extends Error {
  constructor(message, retryable) {
    super(message);
    this.retryable = retryable;
  }
}

const isConfigured = () => Boolean(config.wa.accessToken && config.wa.phoneNumberId);

async function post(payload) {
  if (!isConfigured()) throw new SendError('WhatsApp non configurato (WA_ACCESS_TOKEN, WA_PHONE_NUMBER_ID)', false);
  const url = `https://graph.facebook.com/${config.wa.graphVersion}/${config.wa.phoneNumberId}/messages`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.wa.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    // dopo un timeout il messaggio potrebbe essere partito: meglio non rischiare un doppione
    throw new SendError(`connessione a WhatsApp fallita: ${e.message}`, e.name !== 'TimeoutError');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = data?.error;
    const detail = err ? `${err.message}${err.error_data?.details ? ` - ${err.error_data.details}` : ''}` : '';
    throw new SendError(`WhatsApp ha risposto ${res.status}${detail ? `: ${detail}` : ''}`, res.status === 429 || res.status >= 500);
  }
  return data?.messages?.[0]?.id || null;
}

/** Messaggio libero: consentito solo entro 24 ore dall'ultimo messaggio del destinatario. */
function sendText({ groupId, to, body }) {
  return post({
    recipient_type: groupId ? 'group' : 'individual',
    to: groupId || to,
    type: 'text',
    text: { body },
  });
}

/** Messaggio da template approvato da Meta: l'unico modo per scrivere per primi a un cliente. */
function sendTemplate({ to, name, language, params, payloads }) {
  return post({
    recipient_type: 'individual',
    to,
    type: 'template',
    template: {
      name,
      language: { code: language },
      components: [
        { type: 'body', parameters: params.map((text) => ({ type: 'text', text: String(text) })) },
        ...payloads.map((payload, i) => ({
          type: 'button',
          sub_type: 'quick_reply',
          index: String(i),
          parameters: [{ type: 'payload', payload }],
        })),
      ],
    },
  });
}

module.exports = { sendText, sendTemplate, isConfigured, SendError };
