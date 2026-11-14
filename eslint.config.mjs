import next from 'eslint-config-next';
const config = [...next, { ignores: ['.next/**', 'src/db/migrations/0001_init.ts'] }];
export default config;
