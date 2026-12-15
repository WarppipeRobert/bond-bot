module.exports = {
  apps: [
    {
      name: 'bybit-bot',
      script: 'node_modules/.bin/tsx',
      args: 'src/server.ts',
      cwd: '/root/bybit-bot',
      env: { PROCESS_ROLE: 'all' }
    }
  ]
};
