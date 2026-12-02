import { describe, expect, it, vi } from 'vitest';
import { TermiiSmsSender } from './termii-sms.sender.js';

const config = {
  apiKey: 'k',
  senderId: 'Servora',
  baseUrl: 'https://api.ng.termii.com',
  channel: 'dnd' as const,
};

describe('TermiiSmsSender', () => {
  it('posts the documented payload with an international number without "+"', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ message_id: 'abc' }), { status: 200 }));
    const sender = new TermiiSmsSender(config, fetchMock);
    await expect(sender.send('+2348031234567', 'Your code is 123456')).resolves.toEqual({
      providerMessageId: 'abc',
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('https://api.ng.termii.com/api/sms/send');
    expect(JSON.parse(init.body)).toMatchObject({
      to: '2348031234567',
      from: 'Servora',
      channel: 'dnd',
      type: 'plain',
    });
  });

  it('throws without leaking the response body on HTTP errors', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('code 123456 rejected', { status: 400 }));
    const sender = new TermiiSmsSender(config, fetchMock);
    await expect(sender.send('+2348031234567', 'x')).rejects.toThrow(
      /^Termii send failed with HTTP 400$/,
    );
  });
});
