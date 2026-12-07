// Deferred work (runAfterResponse: notices, push, socket fan-out) must finish
// before a test file ends. Otherwise it logs after teardown, and in a serial
// run (CI) Jest then exits with code 1 although every test passed.
import { flushAfterResponse } from '@app/utils/afterResponse';

afterAll(async () => {
  await flushAfterResponse();
});
