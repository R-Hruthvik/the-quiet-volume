import type { VercelRequest, VercelResponse } from '@vercel/node';
import https from 'node:https';

export const config = {
  maxDuration: 60,
};

// Rate limiting: max 40 requests per 60s per client IP
const rateLimitMap = new Map<string, number[]>();
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 40;
const UPSTREAM_TIMEOUT_MS = 25_000;

function logTTS(event: 'tts_start' | 'tts_success' | 'tts_error' | 'tts_rate_limited', data: Record<string, any>) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    event,
    ...data,
  });
  if (event === 'tts_error') {
    console.error(line);
  } else {
    console.log(line);
  }
}

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  if (rateLimitMap.size > 200) {
    for (const [key, times] of rateLimitMap.entries()) {
      const valid = times.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
      if (valid.length === 0) {
        rateLimitMap.delete(key);
      } else {
        rateLimitMap.set(key, valid);
      }
    }
  }

  const timestamps = (rateLimitMap.get(ip) || []).filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
  if (timestamps.length >= MAX_REQUESTS_PER_WINDOW) {
    return false;
  }
  timestamps.push(now);
  rateLimitMap.set(ip, timestamps);
  return true;
}

async function verifySupabaseToken(
  supabaseUrl: string,
  supabaseAnonKey: string,
  token: string
): Promise<boolean> {
  try {
    const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: supabaseAnonKey,
      },
    });
    return response.ok;
  } catch {
    return false;
  }
}

interface ProxyTTSOptions {
  provider: string;
  hostname: string;
  path: string;
  headers: Record<string, string | number>;
  payload: string;
  contentType: string;
  textLen: number;
  startTime: number;
  logMeta?: Record<string, unknown>;
}

function proxyTTS(req: VercelRequest, res: VercelResponse, opts: ProxyTTSOptions): void {
  const upstream = https.request(
    {
      hostname: opts.hostname,
      port: 443,
      path: opts.path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(opts.payload),
        ...opts.headers,
      },
    },
    (upRes) => {
      const isOk = (upRes.statusCode || 200) < 400;
      logTTS(isOk ? 'tts_success' : 'tts_error', {
        provider: opts.provider,
        ...opts.logMeta,
        status: upRes.statusCode || 200,
        latencyMs: Date.now() - opts.startTime,
        textLen: opts.textLen,
      });
      res.writeHead(upRes.statusCode || 200, {
        'Content-Type': isOk ? opts.contentType : (upRes.headers['content-type'] || 'application/json'),
        'Cache-Control': isOk ? 'public, max-age=86400, s-maxage=86400' : 'no-cache',
      });
      upRes.pipe(res);
    }
  );

  upstream.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
    upstream.destroy(new Error('Upstream request timed out'));
  });

  req.on('close', () => {
    if (!res.writableEnded) {
      upstream.destroy();
    }
  });

  upstream.on('error', (err) => {
    logTTS('tts_error', {
      provider: opts.provider,
      error: err.message,
      latencyMs: Date.now() - opts.startTime,
    });
    if (!res.headersSent) {
      res.status(502).json({ error: `Upstream error: ${err.message}` });
    }
  });

  upstream.write(opts.payload);
  upstream.end();
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  // 1. Fetch metadata & origin guard in production
  const secFetchSite = req.headers['sec-fetch-site'];
  if (secFetchSite === 'cross-site') {
    return res.status(403).json({ error: 'Forbidden: Cross-site request rejected' });
  }

  const originHeader = req.headers.origin || req.headers.referer;
  const origin = Array.isArray(originHeader) ? originHeader[0] : (originHeader || '');
  const hostHeader = req.headers.host;
  const host = Array.isArray(hostHeader) ? hostHeader[0] : (hostHeader || '');

  if (process.env.NODE_ENV === 'production') {
    let originHost = '';
    try {
      originHost = origin ? new URL(origin).host : '';
    } catch {
      originHost = '';
    }
    if (!originHost || !host || originHost !== host) {
      return res.status(403).json({ error: 'Forbidden: Origin mismatch' });
    }
  }

  // 2. Supabase Auth verification when configured
  const supabaseUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const supabaseAnonKey = (
    process.env.SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    ''
  ).trim();

  if (supabaseUrl && supabaseAnonKey) {
    const authHeader = req.headers.authorization;
    const token =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : '';
    if (!token) {
      return res.status(401).json({ error: 'Unauthorized: Missing bearer token' });
    }
    const valid = await verifySupabaseToken(supabaseUrl, supabaseAnonKey, token);
    if (!valid) {
      return res.status(401).json({ error: 'Unauthorized: Invalid session token' });
    }
  }

  // 3. Client IP rate limiting
  const forwardedFor = req.headers['x-forwarded-for'];
  const clientIp = Array.isArray(forwardedFor)
    ? forwardedFor[0]
    : typeof forwardedFor === 'string'
      ? forwardedFor.split(',')[0].trim()
      : req.socket?.remoteAddress || 'unknown';
  if (!checkRateLimit(clientIp)) {
    logTTS('tts_rate_limited', { clientIp });
    res.setHeader('Retry-After', '60');
    return res.status(429).json({ error: 'Rate limit exceeded. Please wait 60 seconds.' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: 'Invalid JSON payload' });
    }
  }

  const { text, provider, voice } = body || {};
  if (!text || typeof text !== 'string') {
    return res.status(400).json({ error: 'Text string is required' });
  }

  // 4. Provider-specific payload character ceiling to preserve quotas & conform to model limits
  const maxCharsByProvider: Record<string, number> = {
    groq: 200,         // Groq Orpheus API enforces hard 200-character max
    deepgram: 2000,    // Deepgram Aura optimal prose limit
    fish: 4000,        // Fish Audio accepts up to 5,000 chars (4,000 saves 50 req/day quota)
    elevenlabs: 5000,  // ElevenLabs Turbo accepts up to 5,000-10,000 chars
  };
  const maxAllowedChars = maxCharsByProvider[provider] || 2000;
  if (text.length > maxAllowedChars) {
    return res.status(400).json({
      error: `Text length (${text.length} chars) exceeds maximum limit of ${maxAllowedChars.toLocaleString()} characters for provider '${provider || 'default'}'.`,
    });
  }

  const startTime = Date.now();
  const deepgramKey = (process.env.DEEPGRAM_API_KEY || '').replace(/^["']|["']$/g, '').trim();
  const elevenKey = (process.env.ELEVENLABS_API_KEY || '').replace(/^["']|["']$/g, '').trim();
  const groqKey = (process.env.GROQ_API_KEY || '').replace(/^["']|["']$/g, '').trim();
  const fishKey = (process.env.FISH_AUDIO_API_KEY || process.env.FISH_AUDIO || '')
    .replace(/^["']|["']$/g, '')
    .trim();

  if (provider === 'fish') {
    if (!fishKey) {
      return res.status(503).json({ error: 'Fish Audio API key not configured on server' });
    }
    return proxyTTS(req, res, {
      provider: 'fish',
      hostname: 'api.fish.audio',
      path: '/v1/tts',
      headers: { Authorization: `Bearer ${fishKey}` },
      payload: JSON.stringify({ text, format: 'mp3', model: 's2.1-pro-free' }),
      contentType: 'audio/mpeg',
      textLen: text.length,
      startTime,
    });
  }

  if (provider === 'elevenlabs') {
    if (!elevenKey) {
      return res.status(503).json({ error: 'ElevenLabs API key not configured on server' });
    }
    const voiceId = voice || 'nPczCjzI2devNBz1zQrb';
    return proxyTTS(req, res, {
      provider: 'elevenlabs',
      hostname: 'api.elevenlabs.io',
      path: `/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
      headers: { 'xi-api-key': elevenKey },
      payload: JSON.stringify({
        text,
        model_id: 'eleven_turbo_v2_5',
        voice_settings: { stability: 0.5, similarity_boost: 0.75 },
      }),
      contentType: 'audio/mpeg',
      textLen: text.length,
      startTime,
      logMeta: { voice: voiceId },
    });
  }

  if (provider === 'groq') {
    if (!groqKey) {
      return res.status(503).json({ error: 'Groq API key not configured on server' });
    }
    const model = voice || 'canopylabs/orpheus-v1-english';
    return proxyTTS(req, res, {
      provider: 'groq',
      hostname: 'api.groq.com',
      path: '/openai/v1/audio/speech',
      headers: { Authorization: `Bearer ${groqKey}` },
      payload: JSON.stringify({
        model,
        input: text,
        voice: 'autumn',
        response_format: 'wav',
      }),
      contentType: 'audio/wav',
      textLen: text.length,
      startTime,
      logMeta: { model },
    });
  }

  // Default Provider: Deepgram Aura
  if (!deepgramKey) {
    return res.status(503).json({ error: 'Deepgram API key not configured on server' });
  }
  const model = voice || 'aura-asteria-en';
  return proxyTTS(req, res, {
    provider: 'deepgram',
    hostname: 'api.deepgram.com',
    path: `/v1/speak?model=${encodeURIComponent(model)}`,
    headers: { Authorization: `Token ${deepgramKey}` },
    payload: JSON.stringify({ text }),
    contentType: 'audio/mpeg',
    textLen: text.length,
    startTime,
    logMeta: { model },
  });
}
