async function calculateParabolicSAR(data, options) {

const opts = typeof options === "number" ? { start: options } : (options || {})
const start = Number(opts.start ?? opts.step ?? 0.02) || 0.02
const increment = Number(opts.increment ?? opts.step ?? 0.02) || 0.02
const max = Number(opts.maximum ?? opts.max ?? 0.2) || 0.2

  const length = data.length;
  const result = [];
  
  if (length === 0) return result;

  const low = (i) => parseFloat(data[i].low);
  const high = (i) => parseFloat(data[i].high);

  let isUptrend = true;
  let af = start;
  let ep = low(0); // extreme point
  let sar = low(0);

  result.push({
    time: data[0].time,
    sar: sar,
    psar: sar,
    parabolic: sar,
    value: sar,
  });

  for (let i = 1; i < length; i++) {
    sar = sar + af * (ep - sar);

    if (isUptrend) {
      if (low(i) < sar) {
        // trend reversal
        isUptrend = false;
        sar = ep;
        ep = low(i);
        af = start;
      } else {
        if (high(i) > ep) {
          ep = high(i);
          af = Math.min(af + increment, max);
        }
      }
    } else {
      if (high(i) > sar) {
        // trend reversal
        isUptrend = true;
        sar = ep;
        ep = high(i);
        af = start;
      } else {
        if (low(i) < ep) {
          ep = low(i);
          af = Math.min(af + increment, max);
        }
      }
    }

    result.push({
      time: data[i].time,
      datetime:new Date(data[i].time * 1000).toISOString(),
      sar: sar,
      psar: sar,
      parabolic: sar,
      value: sar,
    });
  }

  return result;
}
module.exports = { calculateParabolicSAR };
