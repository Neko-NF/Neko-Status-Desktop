// Authoring tool only. The tray loads two small, pre-rendered image sets.
// Run with CHROMIUM=/path/to/chromium node scripts/tray-art.mjs from the checkout.
import { chromium } from 'playwright-core';
import { writeFile, mkdir } from 'node:fs/promises';

function silhouette(awake) {
  const eyes = awake
    ? '<path fill="#fff4cf" d="M4 7.3a1 1 0 0 1 2 0v1.5a1 1 0 0 1-2 0zM10 7.3a1 1 0 0 1 2 0v1.5a1 1 0 0 1-2 0z"/>'
    : '<path d="M3.8 9q1.3 1.8 2.6 0m3.2 0q1.3 1.8 2.6 0" stroke="#def0ff" stroke-width="1.35" stroke-linecap="round" fill="none"/>';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16">
    <path d="M1.3 8 1.6 2.2Q1.7.9 2.9 1.6l3.4 2a10 10 0 0 1 3.4 0l3.4-2q1.2-.7 1.3.6l.3 5.8q2 6.5-6.7 6.5T1.3 8Z"
          fill="#182946" stroke="#d5e7ff" stroke-linejoin="round" stroke-width="1.2"/>
    ${eyes}
    <path d="m7 10 2 0-1 1.3Z" fill="#ffcd83"/>
    ${awake ? '<circle cx="12.75" cy="12.75" r="2.75" stroke="#192846" stroke-width="1" fill="#ffac46"/>' : ''}
  </svg>`;
}
const browser = await chromium.launch(process.env.CHROMIUM ? {executablePath:process.env.CHROMIUM} : {channel:'chrome'});
try {
  const page = await browser.newPage();
  const frames = {resting:{},awake:{}};
  await mkdir('dist/tray-art',{recursive:true});
  for (const key of Object.keys(frames)) {
    const svg = silhouette(key === 'awake');
    for (const size of [16,20,24,28,32,40,48,64]) {
      const bytes = await page.evaluate(async ({svg,size}) => {
        const image = new Image();
        image.src = 'data:image/svg+xml,' + encodeURIComponent(svg);
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = size;
        canvas.getContext('2d').drawImage(image,0,0,size,size);
        return canvas.toDataURL('image/png').split(',')[1];
      },{svg,size});
      frames[key][size] = bytes;
      await writeFile(`dist/tray-art/${key}-${size}.png`,Buffer.from(bytes,'base64'));
    }
  }
  await writeFile('client/assets/tray.json',JSON.stringify(frames,null,2)+'\n');
} finally {
  await browser.close();
}
