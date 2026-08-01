// ============================================================================
// server.js — Live backend entry point
// Mounts: matching engine, chat API, and health/readiness checks.
// ============================================================================
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const matchingRouter = require('./routes/matching');
const chatRouter = require('./routes/chat');
const authRouter = require('./routes/auth');
const safetyRouter = require('./routes/safety');

const REQUIRED_ENV = [
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'OPENAI_API_KEY',
  'RESEND_API_KEY',
  'EMAIL_FROM_ADDRESS',
];
for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    console.error(`Missing required env var: ${key}`);
    process.exit(1);
  }
}

const app = express();

app.use(helmet());
app.use(
  cors({
    origin: (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean),
    credentials: true,
  })
);
app.use(express.json({ limit: '1mb' }));

// General API rate limit — tune per route if some need to be stricter
// (e.g. /api/matches/*/messages should probably be tighter than
// /api/recommendations, which is naturally paginated by the client).
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, slow down.' },
});
app.use('/api', apiLimiter);

// Health checks — point your uptime monitor / load balancer here.
app.get('/health', (req, res) => res.json({ status: 'ok' }));
app.get('/ready', async (req, res) => {
  // Extend this to ping Supabase if you want a true readiness probe.
  res.json({ status: 'ready' });
});

app.use('/api', matchingRouter);
app.use('/api', chatRouter);
app.use('/api', safetyRouter);
// Auth routes carry their own stricter, route-specific rate limits
// (see 10_auth_service.js) on top of the general /api limiter above.
app.use('/api', authRouter);

// Centralized error handler — keeps stack traces out of API responses.
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: 'Internal server error' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Campus Connect API listening on port ${PORT}`);
});

// ----------------------------------------------------------------------------
// DEPLOYMENT NOTES
// ----------------------------------------------------------------------------
// This is a stateless Express app — deploy it anywhere that runs Node:
// Railway, Render, Fly.io, or a container on ECS/Cloud Run. Since chat
// distribution happens through Supabase Realtime (not sockets held open on
// THIS server), you can run multiple instances behind a load balancer with
// zero sticky-session requirements — a meaningful operational simplification
// vs. a dedicated WebSocket server, which would need sticky sessions or a
// pub/sub backplane (Redis) to fan out messages across instances.
//
// Recommended minimal setup:
//   - 2+ instances for redundancy, autoscale on CPU/connections
//   - Put this behind your CDN/LB with HTTPS termination there
//   - Point EXPO_PUBLIC_API_BASE_URL (client) at the LB's public URL
//   - Rotate SUPABASE_SERVICE_ROLE_KEY and OPENAI_API_KEY via your platform's
//     secret manager, never commit them (see .env.example)
// ----------------------------------------------------------------------------
