import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import https from 'node:https';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      // Streaming TTS backend endpoint connecting to Deepgram Aura (primary) and ElevenLabs
      {
        name: 'tts-proxy-middleware',
        configureServer(server) {
          server.middlewares.use('/api/tts/speak', (req, res) => {
            if (req.method !== 'POST') {
              res.statusCode = 405;
              res.end('Method Not Allowed');
              return;
            }
            let body = '';
            req.on('data', (chunk) => {
              body += chunk;
            });
            req.on('end', () => {
              try {
                const { text, provider, voice } = JSON.parse(body || '{}');
                if (!text) {
                  res.statusCode = 400;
                  res.end(JSON.stringify({ error: 'Text is required' }));
                  return;
                }
                const deepgramKey = (process.env.DEEPGRAM_API_KEY || '').replace(/^["']|["']$/g, '').trim();
                const elevenKey = (process.env.ELEVENLABS_API_KEY || '').replace(/^["']|["']$/g, '').trim();
                const groqKey = (process.env.GROQ_API_KEY || '').replace(/^["']|["']$/g, '').trim();
                const fishKey = (process.env.FISH_AUDIO_API_KEY || process.env.FISH_AUDIO || '').replace(/^["']|["']$/g, '').trim();

                const forward = (
                  hostname: string,
                  reqPath: string,
                  headers: Record<string, string | number>,
                  payload: string,
                  contentType: string
                ) => {
                  const upstream = https.request(
                    {
                      hostname,
                      port: 443,
                      path: reqPath,
                      method: 'POST',
                      family: 4,
                      headers: {
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(payload),
                        ...headers,
                      },
                    },
                    (upRes) => {
                      const isOk = (upRes.statusCode || 200) < 400;
                      res.writeHead(upRes.statusCode || 200, {
                        'Content-Type': isOk ? contentType : (upRes.headers['content-type'] || 'application/json'),
                        'Transfer-Encoding': 'chunked',
                      });
                      upRes.pipe(res);
                    }
                  );
                  upstream.on('error', (err) => {
                    if (!res.headersSent) {
                      res.statusCode = 502;
                      res.end(JSON.stringify({ error: err.message }));
                    }
                  });
                  upstream.write(payload);
                  upstream.end();
                };

                if (provider === 'fish') {
                  if (!fishKey) {
                    res.statusCode = 503;
                    res.end(JSON.stringify({ error: 'Fish Audio API key not configured on server' }));
                    return;
                  }
                  return forward(
                    'api.fish.audio',
                    '/v1/tts',
                    { Authorization: `Bearer ${fishKey}` },
                    JSON.stringify({ text, format: 'mp3', model: 's2.1-pro-free' }),
                    'audio/mpeg'
                  );
                }

                if (provider === 'elevenlabs') {
                  if (!elevenKey) {
                    res.statusCode = 503;
                    res.end(JSON.stringify({ error: 'ElevenLabs API key not configured on server' }));
                    return;
                  }
                  const voiceId = voice || 'nPczCjzI2devNBz1zQrb';
                  return forward(
                    'api.elevenlabs.io',
                    `/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
                    { 'xi-api-key': elevenKey },
                    JSON.stringify({
                      text,
                      model_id: 'eleven_turbo_v2_5',
                      voice_settings: { stability: 0.5, similarity_boost: 0.75 },
                    }),
                    'audio/mpeg'
                  );
                }

                if (provider === 'groq') {
                  if (!groqKey) {
                    res.statusCode = 503;
                    res.end(JSON.stringify({ error: 'Groq API key not configured on server' }));
                    return;
                  }
                  const model = voice || 'canopylabs/orpheus-v1-english';
                  return forward(
                    'api.groq.com',
                    '/openai/v1/audio/speech',
                    { Authorization: `Bearer ${groqKey}` },
                    JSON.stringify({
                      model,
                      input: text,
                      voice: 'autumn',
                      response_format: 'wav',
                    }),
                    'audio/wav'
                  );
                }

                // Default / Primary: Deepgram Aura
                if (!deepgramKey) {
                  res.statusCode = 503;
                  res.end(JSON.stringify({ error: 'Deepgram API key not configured on server' }));
                  return;
                }
                const model = voice || 'aura-asteria-en';
                return forward(
                  'api.deepgram.com',
                  `/v1/speak?model=${encodeURIComponent(model)}`,
                  { Authorization: `Token ${deepgramKey}` },
                  JSON.stringify({ text }),
                  'audio/mpeg'
                );
              } catch (err: any) {
                res.statusCode = 400;
                res.end(JSON.stringify({ error: err?.message || 'Invalid JSON' }));
              }
            });
          });
        },
      },
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const rootDir = import.meta.dirname || process.cwd();
          const distDir = path.resolve(rootDir, 'dist');
          const srcAssets = path.resolve(rootDir, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname || process.cwd(), '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
