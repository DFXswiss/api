'use strict';

// A script test ends with exit code 0 when nothing keeps its process alive any
// more, also in the middle of a check: a promise that never settles would count
// as a passed test. mustFinish() turns such an end into a failure; the test
// calls the returned function as its last step.
function mustFinish(name) {
  let finished = false;
  process.on('exit', (code) => {
    if (finished || code !== 0) return;
    console.error('FAIL: ' + name + ': the test ended before its last check');
    process.exitCode = 1;
  });
  return () => {
    finished = true;
  };
}

module.exports = { mustFinish };
