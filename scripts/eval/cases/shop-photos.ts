import 'reflect-metadata';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigService } from '../../../src/config/config.service';
import { ImageEmbeddingsService, type ImagePhoto } from '../../../src/llm/image-embeddings.service';
import type { StoredImageVector } from '../../../src/prisma/mongo/repositories/product-image-vector.repository';
import {
  decidePhoto,
  PHOTO_THRESHOLDS,
  scoreProducts,
  type PhotoScore,
} from '../../../src/retail/image-search';
import type { CatalogueProduct } from '../../../src/retail/products/products.service';
import { assert } from '../assert';

/**
 * Search by photo with the real model, on a shop's own product photos.
 * Nothing is stored. Needs IMAGE_EMBED_URL and PHOTO_EVAL_DIR, a folder with:
 *
 *   products/   <CODE>__<n>.jpg, the shop's photos (the index)
 *   altered/    <CODE>__<n>__<how>.jpg, as customers send them
 *               (services/image-embed/tools/make_eval_set.py makes these)
 *   unrelated/  any photos of things the shop does not sell
 *
 * Checks:
 *  - altered photos find their product: first ≥ 90 %, in the first 3 ≥ 97 %;
 *  - a "sure" answer is right ≥ 99 % of the time;
 *  - a product the shop does not have (its own photos left out of the index)
 *    is never a "sure" match for another product: at most 1 %;
 *  - unrelated photos are never "sure".
 */

const IMAGE = /\.(jpe?g|png|webp)$/i;

function photos(dir: string): Array<{ name: string; photo: ImagePhoto }> {
  return readdirSync(dir)
    .filter((name) => IMAGE.test(name))
    .sort()
    .map((name) => ({
      name,
      photo: {
        bytes: readFileSync(join(dir, name)),
        mimeType: /png$/i.test(name) ? 'image/png' : 'image/jpeg',
      },
    }));
}

const code = (name: string) => name.split('__')[0];
const percent = (part: number, whole: number) => `${((100 * part) / whole).toFixed(1)}%`;

export const shopPhotosCase = {
  name: 'shop-photos',
  async run(): Promise<void> {
    const dir = process.env.PHOTO_EVAL_DIR?.trim();
    const config = new ConfigService();
    const embeddings = new ImageEmbeddingsService(config);
    if (!dir || !embeddings.enabled) {
      console.log('  skipped: set IMAGE_EMBED_URL and PHOTO_EVAL_DIR');
      return;
    }

    const index = photos(join(dir, 'products'));
    const altered = photos(join(dir, 'altered'));
    const unrelated = photos(join(dir, 'unrelated'));
    const started = Date.now();
    const [indexed, queries, others] = await Promise.all([
      embeddings.embedMany(index.map((item) => item.photo)),
      embeddings.embedMany(altered.map((item) => item.photo)),
      embeddings.embedMany(unrelated.map((item) => item.photo)),
    ]);
    const perPhoto = (Date.now() - started) / (index.length + altered.length + unrelated.length);
    console.log(
      `  ${index.length} shop photos, ${altered.length} altered, ${unrelated.length} unrelated`,
    );
    console.log(`  model ${indexed[0]?.model}, ${perPhoto.toFixed(0)} ms per photo`);

    const vectors = new Map<string, StoredImageVector>(
      index.map(({ name }, i) => [
        name,
        { id: name, model: indexed[i].model, vector: indexed[i].vector },
      ]),
    );
    const products = [...new Set(index.map(({ name }) => code(name)))].map(
      (id) =>
        ({
          id,
          code: id,
          name: id,
          photoFileIds: index.filter(({ name }) => code(name) === id).map(({ name }) => name),
        }) as unknown as CatalogueProduct,
    );
    const rank = (i: number, from: CatalogueProduct[], list = queries) =>
      scoreProducts(list[i], from, vectors);

    // 1. Altered photos of products the shop has.
    const byHow = new Map<string, { n: number; first: number; three: number }>();
    let first = 0;
    let three = 0;
    let sure = 0;
    let sureRight = 0;
    let similar = 0;
    let none = 0;
    const rightScores: number[] = [];
    const gaps: number[] = [];
    const misses: string[] = [];
    altered.forEach(({ name }, i) => {
      const ranked = rank(i, products);
      const want = code(name);
      const at = ranked.findIndex((item) => item.product.id === want);
      const how = name.replace(/\.\w+$/, '').split('__')[2] ?? 'other';
      const row = byHow.get(how) ?? { n: 0, first: 0, three: 0 };
      row.n += 1;
      if (at === 0) {
        first += 1;
        row.first += 1;
        rightScores.push(ranked[0].score);
        gaps.push(ranked[0].score - (ranked[1]?.score ?? 0));
      } else {
        misses.push(
          `${name}: ${ranked[0]?.product.id} ${ranked[0]?.score.toFixed(3)}, wanted #${at + 1}`,
        );
      }
      if (at >= 0 && at < 3) {
        three += 1;
        row.three += 1;
      }
      byHow.set(how, row);
      const match = decidePhoto(ranked);
      if (match.kind === 'sure') {
        sure += 1;
        if (match.product.id === want) sureRight += 1;
      } else if (match.kind === 'similar') similar += 1;
      else none += 1;
    });

    // 2. A product the shop does not have: its own photos are left out.
    const presentRanked = altered.map((_, i) => rank(i, products));
    const absentRanked = altered.map(({ name }, i) =>
      rank(
        i,
        products.filter((product) => product.id !== code(name)),
      ),
    );
    let heldOutSure = 0;
    const heldOutTop: number[] = [];
    const heldOutKinds = { sure: 0, similar: 0, none: 0 };
    altered.forEach(({ name }, i) => {
      const without = products.filter((product) => product.id !== code(name));
      const ranked: PhotoScore[] = rank(i, without);
      heldOutTop.push(ranked[0]?.score ?? 0);
      const match = decidePhoto(ranked);
      heldOutKinds[match.kind] += 1;
      if (match.kind === 'sure') heldOutSure += 1;
    });

    // 3. Photos of other things.
    const unrelatedKinds = { sure: 0, similar: 0, none: 0 };
    const unrelatedTop: number[] = [];
    unrelated.forEach((_, i) => {
      const ranked = rank(i, products, others);
      unrelatedTop.push(ranked[0]?.score ?? 0);
      unrelatedKinds[decidePhoto(ranked).kind] += 1;
    });

    const quantiles = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b);
      const at = (q: number) =>
        sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]?.toFixed(3);
      return `min ${at(0)} p5 ${at(0.05)} p50 ${at(0.5)} p95 ${at(0.95)} max ${at(1)}`;
    };
    console.log(
      `  thresholds: sure ≥ ${PHOTO_THRESHOLDS.sure} (gap ${PHOTO_THRESHOLDS.gap}), similar ≥ ${PHOTO_THRESHOLDS.similar}`,
    );
    for (const [how, row] of byHow) {
      console.log(
        `    ${how.padEnd(11)} first ${percent(row.first, row.n)}  top-3 ${percent(row.three, row.n)}`,
      );
    }
    console.log(
      `  altered: first ${percent(first, altered.length)}, top-3 ${percent(three, altered.length)}`,
    );
    console.log(`    replies: sure ${sure} (${sureRight} right), similar ${similar}, none ${none}`);
    console.log(`    right product's score: ${quantiles(rightScores)}`);
    console.log(`    lead over the next:    ${quantiles(gaps)}`);
    console.log(
      `  not in the shop: sure ${heldOutKinds.sure}, similar ${heldOutKinds.similar}, none ${heldOutKinds.none}`,
    );
    console.log(`    best score: ${quantiles(heldOutTop)}`);
    console.log(
      `  unrelated: sure ${unrelatedKinds.sure}, similar ${unrelatedKinds.similar}, none ${unrelatedKinds.none}`,
    );
    console.log(`    best score: ${quantiles(unrelatedTop)}`);
    for (const miss of misses.slice(0, 8)) console.log(`    miss ${miss}`);

    // Which thresholds would have done best: right sure answers, with wrong ones ≤ 1 %.
    const options: Array<{ sure: number; gap: number; found: number; wrong: number }> = [];
    for (let sureAt = 0.85; sureAt <= 0.97; sureAt += 0.005) {
      for (let gap = 0; gap <= 0.12; gap += 0.01) {
        const limits = { ...PHOTO_THRESHOLDS, sure: sureAt, gap };
        const found = presentRanked.filter((ranked, i) => {
          const match = decidePhoto(ranked, limits);
          return match.kind === 'sure' && match.product.id === code(altered[i].name);
        }).length;
        const wrong =
          absentRanked.filter((ranked) => decidePhoto(ranked, limits).kind === 'sure').length +
          presentRanked.filter((ranked, i) => {
            const match = decidePhoto(ranked, limits);
            return match.kind === 'sure' && match.product.id !== code(altered[i].name);
          }).length;
        options.push({ sure: sureAt, gap, found, wrong });
      }
    }
    const safe = options
      .filter((option) => option.wrong / altered.length <= 0.01)
      .sort((a, b) => b.found - a.found || a.wrong - b.wrong)
      .slice(0, 5);
    console.log('  best thresholds with ≤ 1% wrong sure answers:');
    for (const option of safe) {
      console.log(
        `    sure ≥ ${option.sure.toFixed(3)} gap ${option.gap.toFixed(2)}: ${percent(option.found, altered.length)} sure and right, ${option.wrong} wrong`,
      );
    }

    assert(first / altered.length >= 0.9, `first ${percent(first, altered.length)} < 90%`);
    assert(three / altered.length >= 0.97, `top-3 ${percent(three, altered.length)} < 97%`);
    assert(
      !sure || sureRight / sure >= 0.99,
      `sure answers right only ${percent(sureRight, sure)}`,
    );
    assert(
      heldOutSure / altered.length <= 0.01,
      `${heldOutSure} photos of products the shop lacks were a sure match`,
    );
    assert(unrelatedKinds.sure === 0, `${unrelatedKinds.sure} unrelated photos were a sure match`);
  },
};
