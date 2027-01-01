import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { secureHeaders } from 'hono/secure-headers';
import { getEnv } from './config/env.js';
import {
  fail,
  handleGlobalError,
  handleNotFound,
  ok,
} from './lib/response.js';
import { requestGuard } from './request.js';
import aiRoutes from './routes/ai.js';
import authRoutes from './routes/auth.js';
import chatRoutes from './routes/chat.js';
import healthRoutes from './routes/health.js';
import homeRoutes from './routes/home.js';
import adminRoutes from './routes/admin.js';
import appsRoutes from './routes/apps.js';
import deviceLinkRoutes from './routes/deviceLink.js';
import movieDataRoutes from './routes/movieData.js';
import moviesRoutes from './routes/movies.js';
import remindersRoutes from './routes/reminders.js';
import todoCategoriesRoutes from './routes/todoCategories.js';
import todosRoutes from './routes/todos.js';
import usersRoutes from './routes/users.js';
import type { AppEnv } from './types/hono.js';

const app = new Hono<AppEnv>();

// Urutan middleware wajib: secureHeaders -> requestGuard -> bodyLimit -> route
app.use('*', secureHeaders());
app.use('*', requestGuard);
app.use('*', async (c, next) => {
  const maxBytes = Math.floor(getEnv().AI_MAX_BODY_MB * 1024 * 1024);
  const limiter = bodyLimit({
    maxSize: maxBytes,
    onError: (ctx) =>
      fail(
        ctx,
        413,
        'PAYLOAD_TOO_LARGE',
        'Ukuran data terlalu besar. Kompres gambar atau kurangi ukuran lampiran terlebih dahulu.',
      ),
  });
  return limiter(c, next);
});

app.get('/', (c) => {
  return ok(c, { service: 'FX Intelligence Backend', version: 'v1' });
});

app.route('/api/v1', healthRoutes);
app.route('/api/v1/auth', authRoutes);
app.route('/api/v1/users', usersRoutes);
app.route('/api/v1/todos', todosRoutes);
app.route('/api/v1/todo-categories', todoCategoriesRoutes);
app.route('/api/v1/chat', chatRoutes);
app.route('/api/v1/home', homeRoutes);
app.route('/api/v1/apps', appsRoutes);
app.route('/api/v1/device-link', deviceLinkRoutes);
app.route('/api/v1/admin', adminRoutes);
app.route('/api/v1/movies/me', movieDataRoutes);
app.route('/api/v1/movies', moviesRoutes);
app.route('/api/v1/reminders', remindersRoutes);
app.route('/api/v1/ai', aiRoutes);

app.notFound(handleNotFound);
app.onError(handleGlobalError);

export default app;
