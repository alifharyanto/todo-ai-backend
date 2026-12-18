import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { secureHeaders } from 'hono/secure-headers';
import { getEnv } from './config/env';
import {
  fail,
  handleGlobalError,
  handleNotFound,
  ok,
} from './lib/response';
import { requestGuard } from './request';
import aiRoutes from './routes/ai';
import authRoutes from './routes/auth';
import chatRoutes from './routes/chat';
import healthRoutes from './routes/health';
import homeRoutes from './routes/home';
import remindersRoutes from './routes/reminders';
import todoCategoriesRoutes from './routes/todoCategories';
import todosRoutes from './routes/todos';
import usersRoutes from './routes/users';
import type { AppEnv } from './types/hono';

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
app.route('/api/v1/reminders', remindersRoutes);
app.route('/api/v1/ai', aiRoutes);

app.notFound(handleNotFound);
app.onError(handleGlobalError);

export default app;
