// PM2 process file:  pm2 start ecosystem.config.js && pm2 save
module.exports = {
  apps: [{
    name: 'wa-portal',
    script: 'src/server.js',
    node_args: '--env-file-if-exists=.env --disable-warning=ExperimentalWarning',
    instances: 1,            // must stay 1: the sending queue runs inside the app
    autorestart: true,
    max_memory_restart: '400M',
    env: { NODE_ENV: 'production' },
  }],
};
