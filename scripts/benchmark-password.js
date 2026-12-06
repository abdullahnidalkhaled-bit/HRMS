// Measures scrypt on THIS machine so the password-hash cost is chosen from numbers, not from habit (SEC-3).
//
//   npm run bench:password
//
// For each cost it prints the time of one hash, the memory one hash needs (128 * N * r bytes), and the throughput
// when several hashes run at once on the libuv thread pool (what a login flood does). Pick the largest cost whose
// single-hash time stays reasonable for your users (OWASP's minimum is N=2^17; 100 to 500 ms is a common target)
// AND whose concurrent throughput leaves the pool free for everything else, then set PASSWORD_SCRYPT_LOG2_N and
// PASSWORD_HASH_CONCURRENCY. The numbers depend on the CPU: run it on the machine that serves the application.
const crypto = require("node:crypto");
const os = require("node:os");

const R = 8;
const P = 1;
const KEY_LENGTH = 64;
const MiB = 1024 * 1024;

const scrypt = (log2N) =>
  new Promise((resolve, reject) => {
    const N = 2 ** log2N;
    crypto.scrypt("benchmark-password", crypto.randomBytes(16), KEY_LENGTH, { N, r: R, p: P, maxmem: 256 * MiB }, (err) =>
      err ? reject(err) : resolve(),
    );
  });

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function timeOne(log2N, samples = 5) {
  await scrypt(log2N); // warm up
  const times = [];
  for (let i = 0; i < samples; i++) {
    const started = process.hrtime.bigint();
    await scrypt(log2N);
    times.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  return median(times);
}

async function throughput(log2N, concurrency, total = 16) {
  let next = 0;
  let peakRss = process.memoryUsage().rss;
  const sampler = setInterval(() => (peakRss = Math.max(peakRss, process.memoryUsage().rss)), 10);
  const started = process.hrtime.bigint();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < total) {
        next += 1;
        await scrypt(log2N);
      }
    }),
  );
  clearInterval(sampler);
  const seconds = Number(process.hrtime.bigint() - started) / 1e9;
  return { perSecond: total / seconds, peakRssMiB: peakRss / MiB };
}

async function main() {
  console.log(`node ${process.version} | ${os.cpus().length} logical CPUs (${os.cpus()[0].model.trim()}) | UV_THREADPOOL_SIZE=${process.env.UV_THREADPOOL_SIZE ?? "4 (default)"}`);
  console.log("scrypt r=8 p=1, 64-byte key\n");
  console.log("log2N  memory/hash   one hash    hashes/s at concurrency 1 | 2 | 4      peak RSS (conc. 4)");
  for (const log2N of [14, 15, 16, 17]) {
    const one = await timeOne(log2N);
    const c1 = await throughput(log2N, 1);
    const c2 = await throughput(log2N, 2);
    const c4 = await throughput(log2N, 4);
    const memory = (128 * 2 ** log2N * R) / MiB;
    console.log(
      `${String(log2N).padStart(5)}  ${`${memory} MiB`.padStart(10)}  ${`${one.toFixed(0)} ms`.padStart(8)}    ` +
        `${c1.perSecond.toFixed(1).padStart(5)} | ${c2.perSecond.toFixed(1).padStart(5)} | ${c4.perSecond.toFixed(1).padStart(5)}                  ${c4.peakRssMiB.toFixed(0)} MiB`,
    );
  }
}

main();
