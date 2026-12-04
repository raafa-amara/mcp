import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';


const KEY = process.env.MCP_API_KEY || 'dev-key-change-me';
const ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean);

// Nettoie un texte et refuse les phrases qui ressemblent à une instruction pour l'IA
const clean = s => s.normalize('NFKC')
  .replace(/[\u0000-\u001f\u007f<>`{}]/g, ' ')
  .replace(/\s+/g, ' ').trim();
const INJECTION = /(ignore|oublie|disregard|forget).{0,40}(instruction|consigne|prompt|previous|précédent)|system prompt|you are now|tu es maintenant/i;
const safeText = (max, min = 0) =>
  z.string().min(min).max(max).transform(clean)
    .refine(s => !INJECTION.test(s), 'Texte refusé : il ressemble à une instruction pour une IA.');

// Comparaison de clé en temps constant
const sameKey = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// Portier : origine, clé API, limite de requêtes
const hits = new Map();
const guard = (req, res, next) => {
  const origin = req.headers.origin;
  if (origin && !ORIGINS.includes(origin))
    return res.status(403).json({ error: 'Origin interdite' });

  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ') || !sameKey(h.slice(7), KEY))
    return res.status(401).json({ error: 'Clé API manquante ou invalide' });

  const now = Date.now();
  const recent = (hits.get(req.ip) || []).filter(t => now - t < 60_000);
  if (recent.length >= 60)
    return res.status(429).json({ error: 'Trop de requêtes' });
  hits.set(req.ip, [...recent, now]);
  next();
};

// 1. Vos données (remplacez-les par celles de votre musée)
const ROOMS = ['Énergie', 'Santé', 'Climat', 'Espace'];

const inventions = [
  { name: 'Fusion compacte', room: 'Énergie', year: 2034 },
  { name: 'Hydrogène vert bon marché', room: 'Énergie', year: 2029 },
  { name: 'Vaccin universel', room: 'Santé', year: 2032 },
  { name: 'Dépistage précoce par IA', room: 'Santé', year: 2036 },
  { name: 'Reforestation par drones', room: 'Climat', year: 2030 },
  { name: 'Base lunaire', room: 'Espace', year: 2043 },
];
const pending = new Map(); // codes de confirmation en attente

// 2. Le serveur MCP et son tool
function buildServer() {
  const server = new McpServer({ name: 'musee', version: '1.0.0' });

  server.registerTool(
    'search_inventions',
    {
      title: 'Chercher des inventions',
      description: 'Cherche des inventions du musée par mot-clé dans le nom.',
      inputSchema: { query: z.string().describe('Mot-clé à chercher') },
    },
    async ({ query }) => {
      const found = inventions.filter(i =>
        i.name.toLowerCase().includes(query.toLowerCase()));
      return { content: [{ type: 'text', text: JSON.stringify(found) }] };
    }
  );
  server.registerTool(
    'get_room_overview',
    {
      title: 'Résumé d’une salle',
      description: 'Donne le nombre d’inventions et la liste des inventions d’une salle du musée.',
      inputSchema: { room: z.enum(ROOMS).describe('Nom de la salle') },
    },
    async ({ room }) => {
      const items = inventions.filter(i => i.room === room);
      const result = { room, count: items.length, inventions: items };
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }
  );
    server.registerTool(
    'plan_visit',
    {
      title: 'Planifier une visite',
      description: 'Compose un parcours chronologique selon le temps disponible (environ 6 minutes par invention).',
      inputSchema: {
        minutes: z.number().int().min(10).max(240).describe('Durée de la visite en minutes'),
      },
    },
    async ({ minutes }) => {
      const stops = [...inventions]
        .sort((a, b) => a.year - b.year)
        .slice(0, Math.floor(minutes / 6));
      return { content: [{ type: 'text', text: JSON.stringify({ minutes, stops }) }] };
    }
  );
  server.registerTool(
    'add_invention',
    {
      title: 'Ajouter une invention au musée',
      description:
        'Ajoute une invention au musée. ACTION SENSIBLE en 2 étapes : ' +
        '1) appeler sans confirmation_code pour obtenir un aperçu et un code ; ' +
        '2) montrer l’aperçu à l’utilisateur et, seulement s’il est d’accord, ' +
        'rappeler avec les mêmes valeurs et le confirmation_code.',
      inputSchema: {
        name: safeText(80, 2),
        room: z.enum(ROOMS),
        year: z.number().int().min(2006).max(2046),
        confirmation_code: z.string().optional(),
      },
    },
    async ({ name, room, year, confirmation_code }) => {
      const inv = { name, room, year };

      // Étape 1 : pas de code -> on propose, on n'ajoute rien
      if (!confirmation_code) {
        const code = crypto.randomBytes(4).toString('hex');
        pending.set(code, { inv, expires: Date.now() + 5 * 60 * 1000 });
        return { content: [{ type: 'text', text: JSON.stringify({
          status: 'confirmation_required',
          preview: inv,
          confirmation_code: code,
          message: 'Montre cet aperçu à l’utilisateur et demande son accord avant de continuer.',
        }) }] };
      }

      // Étape 2 : on vérifie le code
      const p = pending.get(confirmation_code);
      pending.delete(confirmation_code); // usage unique
      if (!p || p.expires < Date.now() || JSON.stringify(p.inv) !== JSON.stringify(inv)) {
        return { isError: true, content: [{ type: 'text',
          text: 'Code invalide, expiré, ou contenu modifié depuis l’aperçu.' }] };
      }
      inventions.push(inv);
      return { content: [{ type: 'text', text: JSON.stringify({ status: 'added', invention: inv }) }] };
    }
  );
  return server;
}

// 3. L'endpoint HTTP /mcp
const app = express();
app.use(express.json({ limit: '50kb' }));
app.use(express.static('public'));
app.get('/api/inventions', (req, res) => res.json({ rooms: ROOMS, inventions }));
app.post('/mcp', guard, async (req, res) => {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
app.listen(3000, () => console.log('MCP sur http://localhost:3000/mcp'));