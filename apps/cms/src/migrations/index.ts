import * as migration_20261224_210211_initial from './20261224_210211_initial';

export const migrations = [
  {
    up: migration_20261224_210211_initial.up,
    down: migration_20261224_210211_initial.down,
    name: '20261224_210211_initial',
  },
];
