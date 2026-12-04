import { createApp } from './adapters/http/app.js';

const PORT = Number(process.env.PORT || 8001);
const INSTANCE_ID = process.env.INSTANCE_ID || `api-${PORT}`;

const app = createApp();
app.listen(PORT, () => {
  console.log(`[${INSTANCE_ID}] CHA-BAGAN OPS API listening on http://localhost:${PORT}`);
});
