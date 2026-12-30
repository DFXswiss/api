'use strict';

// Makes the Postgres client package unloadable, under its name and under the
// node_modules path TypeORM falls back to.
const Module = require('module');
const orig = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'pg' || /[\\/]node_modules[\\/]pg$/.test(request)) throw new Error('pg missing');
  return orig.call(this, request, parent, isMain);
};
