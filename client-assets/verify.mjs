import { readdir,readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import sharp from 'sharp';
const root=new URL('./',import.meta.url),files=(await readdir(new URL('flags/',root))).filter(f=>f.endsWith('-gray.png'));
assert.ok(files.length>=250);
const androidFiles=await readdir(new URL('android-res/drawable-nodpi/',root));assert.ok(androidFiles.every(f=>/^flag_[a-z]{2}(?:_gray)?\.png$/.test(f)),"Android resource names must be valid");
for(const file of files){
 const {data,info}=await sharp(new URL('flags/'+file,root).pathname).removeAlpha().raw().toBuffer({resolveWithObject:true});
 assert.equal(info.width,60);assert.equal(info.height,40);assert.equal(info.channels,3);
 for(let i=0;i<data.length;i+=3)assert.ok(data[i]===data[i+1]&&data[i]===data[i+2],file+' contains colored pixels');
 const android=file.replace('-gray','_gray');assert.deepEqual(await readFile(new URL('flags/'+file,root)),await readFile(new URL('android-res/drawable-nodpi/flag_'+android,root)));
}
const us=await sharp(new URL('flags/us.png',root).pathname).removeAlpha().raw().toBuffer();assert.ok(us.some((_,i)=>i%3===0&&us[i]!==us[i+1]));
console.log(`PASS ${files.length} grayscale flag pairs and color assets`);
