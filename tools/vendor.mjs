// 인식 엔진(tesseract.js)과 한국어·영어 학습 데이터를 vendor/로 복사한다.
// 외부 CDN을 쓰지 않고 앱과 같은 주소에서만 불러오게 하려는 것 (공급망 위험 최소화, CSP connect-src 'self').
//
// 사용법 (capture-app 폴더에서):
//   npm install        # package.json에 버전 고정
//   node tools/vendor.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nm = path.join(root, 'node_modules');
const out = path.join(root, 'vendor');

const files = [
  ['tesseract.js/dist/tesseract.min.js', 'tesseract.min.js'],
  ['tesseract.js/dist/worker.min.js', 'worker.min.js'],
  ['tesseract.js-core/tesseract-core-simd-lstm.wasm.js', 'core/tesseract-core-simd-lstm.wasm.js'],
  ['tesseract.js-core/tesseract-core-lstm.wasm.js', 'core/tesseract-core-lstm.wasm.js'],
  ['@tesseract.js-data/kor/4.0.0_best_int/kor.traineddata.gz', 'lang/kor.traineddata.gz'],
  ['@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz', 'lang/eng.traineddata.gz'],
];

for (const [from, to] of files) {
  const dst = path.join(out, to);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(path.join(nm, from), dst);
  console.log(`${to}  ${(fs.statSync(dst).size / 1024).toFixed(0)} KB`);
}
fs.copyFileSync(path.join(nm, 'tesseract.js/LICENSE.md'), path.join(out, 'LICENSE-tesseract.js.md'));
