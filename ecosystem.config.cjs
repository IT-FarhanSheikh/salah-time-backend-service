module.exports = {
  apps: [{
    name: 'salah-time',
    cwd: '/opt/nodeapp/current',
    script: 'src/server.js',
    interpreter: '/usr/local/bin/node',
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    watch: false,
    restart_delay: 2000,
    max_memory_restart: '250M',
    kill_timeout: 10000,
    out_file: '/opt/nodeapp/pm2/logs/salah-time-out.log',
    error_file: '/opt/nodeapp/pm2/logs/salah-time-error.log',
    env: { NODE_ENV: 'production' },
  }],
};
