import * as migration_20261224_204504_initial from './20261224_204504_initial';

export const migrations = [
  {
    up: migration_20261224_204504_initial.up,
    down: migration_20261224_204504_initial.down,
    name: '20261224_204504_initial',
  },
];
