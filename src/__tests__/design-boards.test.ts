import { mkdirSync,mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach,beforeEach,expect,it } from 'vitest';
let root:string;
beforeEach(()=>{root=mkdtempSync(join(tmpdir(),'burt-board-list-'));mkdirSync(join(root,'png'));});
afterEach(()=>rmSync(root,{recursive:true,force:true}));
const check=async()=>{const {designBoards}=await import(pathToFileURL(resolve('scripts/design-boards.mjs')).href);return designBoards(root);};
function board(name:string){writeFileSync(join(root,name+'.html'),'<p>Board</p>');writeFileSync(join(root,'png',name+'.png'),'placeholder; pixel checker validates bytes later');}
it('discovers one or any number of boards with attribute order and quote variations',async()=>{board('One');board('Two');writeFileSync(join(root,'index.html'),`<iframe height='900' loading='lazy' src='One.html' width='1440'></iframe><iframe width="390" src="Two.html" height="844"></iframe>`);expect(await check()).toEqual([{file:'One.html',width:1440,height:900},{file:'Two.html',width:390,height:844}]);});
it('reports every missing and extra PNG filename together',async()=>{board('One');writeFileSync(join(root,'index.html'),'<iframe src="Missing.html" width="1" height="1"></iframe><iframe src="Other.html" width="1" height="1"></iframe>');await expect(check()).rejects.toThrow('Missing PNG: Missing.png, Other.png; Extra PNG: One.png; Missing or nonregular file: Missing.html, Other.html');});
it.each(['','<iframe src="../outside.html" width="1" height="1">','<iframe src="https://outside.test/a.html" width="1" height="1">','<iframe src="One.html" width="0" height="1">','<iframe src="One.html" width="1" height="1"><iframe src="One.html" width="1" height="1">'])('rejects empty, unsafe, invalid or duplicate inventory %#',async index=>{board('One');writeFileSync(join(root,'index.html'),index);await expect(check()).rejects.toThrow();});
