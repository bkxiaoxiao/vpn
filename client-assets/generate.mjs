import { createRequire } from 'node:module';
import { readdir, readFile, mkdir, writeFile, copyFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
const root=path.dirname(new URL(import.meta.url).pathname),require=createRequire(import.meta.url);
const source=path.join(path.dirname(require.resolve('country-flag-icons/package.json')),'3x2');
const targets=['flags','android-res/drawable-nodpi'];
for(const target of targets){await mkdir(path.join(root,target),{recursive:true});for(const file of await readdir(path.join(root,target)))if(file.endsWith('.png'))await unlink(path.join(root,target,file));}
const globe='<svg xmlns="http://www.w3.org/2000/svg" width="60" height="40" viewBox="0 0 60 40"><rect width="60" height="40" rx="4" fill="#e8efeb"/><g fill="none" stroke="#287c65" stroke-width="2"><circle cx="30" cy="20" r="15"/><ellipse cx="30" cy="20" rx="7" ry="15"/><path d="M15 20h30M18 12h24M18 28h24"/></g></svg>';
const rows=(await readdir(source)).filter(f=>/^[a-z]{2}\.svg$/i.test(f)).map(f=>[f.slice(0,-4).toLowerCase(),path.join(source,f)]);
for(const [code,file] of [...rows,['zz',null]]) {
 const input=file?await readFile(file):Buffer.from(globe);
 const color=await sharp(input).resize(60,40,{fit:'fill'}).png().toBuffer();
 const gray=await sharp(color).grayscale().toColourspace('srgb').png().toBuffer();
 await writeFile(path.join(root,'flags',code+'.png'),color);await writeFile(path.join(root,'flags',code+'-gray.png'),gray);
 await writeFile(path.join(root,'android-res/drawable-nodpi','flag_'+code+'.png'),color);await writeFile(path.join(root,'android-res/drawable-nodpi','flag_'+code+'_gray.png'),gray);
}
await mkdir(path.join(root,'licenses'),{recursive:true});
await copyFile(path.join(root,'FLAG-LICENSE'),path.join(root,'licenses','FLAG-LICENSE.txt'));
console.log(`${rows.length+1} country and unknown icons generated in color and grayscale.`);
