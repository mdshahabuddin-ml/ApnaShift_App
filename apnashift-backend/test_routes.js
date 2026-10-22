import { createApp } from './src/app.js';

const app = createApp();

app._router.stack.forEach((layer) => {
  if (layer.name === 'router' && layer.handle.stack) {
    layer.handle.stack.forEach((r) => {
      if (r.route && r.route.path.includes('settlements')) {
        console.log('Found:', r.route.path, 'methods:', Object.keys(r.route.methods));
      }
    });
  }
});