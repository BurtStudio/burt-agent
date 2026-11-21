import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect,it } from 'vitest';
const strip=(path:string)=>readFileSync(new URL(path,import.meta.url),'utf8').replace(/^import .*;$/gm,'').replace(/^export /gm,'');
const translations:Record<string,string>={'Test engineer':'テストエンジニア','Security auditor':'セキュリティ監査担当'};
const {stepEventLabel,transcript}=runInNewContext(strip('../../web/public/js/a2a-messages.js')+'\n'+strip('../../web/public/js/agent-labels.js')+'\n'+strip('../../web/public/js/ui.js')+'\n({stepEventLabel,transcript});',{h:(tag:string,_attrs:unknown,...children:unknown[])=>({tag,children}),tr:(_zh:string,en:string)=>(translations[en]??en)});
const agents={tester:{id:'tester',builtin:true,name:'测试工程师'},auditor:{id:'auditor',builtin:true,name:'安全审计员'}};
it('uses the Japanese built-in name for structured pipeline steps',()=>{expect(stepEventLabel({text:'2/4 · 测试工程师',data:{agentId:'tester'}},agents)).toBe('2/4 · テストエンジニア');});
it('recovers identities from the persisted plan for earlier step events',()=>{const plan={type:'plan',data:{steps:[{id:'pipeline-1',agentId:'tester'}]}};expect(stepEventLabel({text:'2/4 · 测试工程师',data:{stepId:'pipeline-1'}},agents,[plan])).toBe('2/4 · テストエンジニア');});
it('preserves renamed agents, custom roles and unstructured legacy events',()=>{expect(stepEventLabel({text:'1/2 · 安全审计员',data:{agentId:'auditor'}},{...agents,auditor:{...agents.auditor,name:'My reviewer'}})).toBe('1/2 · My reviewer');expect(stepEventLabel({text:'1/2 · 安全审计员',data:{}},agents)).toBe('1/2 · 安全审计员');expect(stepEventLabel({text:'old stage',data:{agentId:'missing'}},agents)).toBe('old stage');});

it('renders an individual chat row using the complete run plan context',()=>{const step={type:'step',text:'2/4 · 测试工程师',data:{stepId:'pipeline-1'}};const context=[{type:'plan',data:{steps:[{id:'pipeline-1',agentId:'tester'}]}},step];const rows=transcript([step],agents,context);expect(rows[0].children).toEqual(['2/4 · テストエンジニア']);});
