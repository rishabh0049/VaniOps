/** A small metrics registry that renders the Prometheus text format. No dependencies, bounded label sets. */
export type Labels = Record<string, string>;
export const latencyBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

const escapeValue = (value: string) => value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
const labelText = (labels: Labels) => Object.entries(labels).sort(([a], [b]) => a.localeCompare(b))
  .map(([name, value]) => `${name}="${escapeValue(value)}"`).join(",");
const wrap = (text: string) => text ? `{${text}}` : "";
const number = (value: number) => Number.isFinite(value) ? String(value) : "0";

interface Series { counts: number[]; sum: number; count: number }

export class Metrics {
  private readonly counters = new Map<string, {help: string; values: Map<string, number>}>();
  private readonly gauges = new Map<string, {help: string; read: () => number | Array<[Labels, number]>}>();
  private readonly histograms = new Map<string, {help: string; buckets: number[]; series: Map<string, Series>}>();

  inc(name: string, help: string, labels: Labels = {}, by = 1): void {
    let counter = this.counters.get(name);
    if (!counter) this.counters.set(name, counter = {help, values: new Map()});
    const key = labelText(labels);
    counter.values.set(key, (counter.values.get(key) ?? 0) + by);
  }

  gauge(name: string, help: string, read: () => number | Array<[Labels, number]>): void {
    this.gauges.set(name, {help, read});
  }

  observe(name: string, help: string, value: number, labels: Labels = {}, buckets = latencyBuckets): void {
    let histogram = this.histograms.get(name);
    if (!histogram) this.histograms.set(name, histogram = {help, buckets, series: new Map()});
    const key = labelText(labels);
    let series = histogram.series.get(key);
    if (!series) histogram.series.set(key, series = {counts: histogram.buckets.map(() => 0), sum: 0, count: 0});
    histogram.buckets.forEach((bound, index) => { if (value <= bound) series.counts[index]++; });
    series.sum += value;
    series.count++;
  }

  /** The current value of one counter series, for tests and the JSON endpoint. */
  value(name: string, labels: Labels = {}): number {
    return this.counters.get(name)?.values.get(labelText(labels)) ?? 0;
  }

  render(): string {
    const lines: string[] = [];
    for (const [name, {help, values}] of this.counters) {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} counter`);
      for (const [labels, value] of values) lines.push(`${name}${wrap(labels)} ${number(value)}`);
    }
    for (const [name, {help, read}] of this.gauges) {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
      const value = read();
      if (typeof value === "number") lines.push(`${name} ${number(value)}`);
      else for (const [labels, item] of value) lines.push(`${name}${wrap(labelText(labels))} ${number(item)}`);
    }
    for (const [name, {help, buckets, series}] of this.histograms) {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} histogram`);
      for (const [labels, item] of series) {
        const join = (extra: string) => wrap([labels, extra].filter(Boolean).join(","));
        buckets.forEach((bound, index) => lines.push(`${name}_bucket${join(`le="${bound}"`)} ${item.counts[index]}`));
        lines.push(`${name}_bucket${join('le="+Inf"')} ${item.count}`, `${name}_sum${wrap(labels)} ${number(item.sum)}`,
          `${name}_count${wrap(labels)} ${item.count}`);
      }
    }
    return lines.join("\n") + "\n";
  }
}
