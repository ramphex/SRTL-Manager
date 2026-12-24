/**
 * File calls share a pool of 4 threads by default, so four opens stuck on a stalled mount would hold up every other
 * file call. Imported first by each process, because the pool takes its size when it is first used.
 */
process.env.UV_THREADPOOL_SIZE ??= "16";
