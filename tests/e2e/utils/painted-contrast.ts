import type { Locator } from '@playwright/test';

export function paintedContrast(text: Locator, pseudo?: '::placeholder') {
  return text.evaluate((element, part) => {
    const channels = (colour: string) => colour.match(/[\d.]+/g)!.map(Number);
    const over = ([red, green, blue, alpha = 1]: number[], under: number[]) =>
      [red, green, blue].map((channel, index) => channel * alpha + under[index] * (1 - alpha));
    const luminance = (colour: number[]) => {
      const [red, green, blue] = colour.map(channel => channel / 255)
        .map(channel => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    };
    const layers: number[][] = [];
    for (let layer: Element | null = element; layer; layer = layer.parentElement) {
      layers.push(channels(getComputedStyle(layer).backgroundColor));
    }
    const behind = layers.reduceRight((under, layer) => over(layer, under), [255, 255, 255]);
    const [darker, lighter] = [behind, over(channels(getComputedStyle(element, part).color), behind)]
      .map(luminance)
      .sort((left, right) => left - right);
    return (lighter + 0.05) / (darker + 0.05);
  }, pseudo);
}
