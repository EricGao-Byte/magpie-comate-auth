import test from 'node:test'
import assert from 'node:assert/strict'
import {ComateAuthPlugin} from './index.mjs'

// Synthetic protocol fixtures only; no user requests or evaluation artifacts.
const tools = [
  {type:'function',function:{name:'read',parameters:{type:'object',properties:{path:{type:'string'},offset:{type:'integer'},limit:{type:'integer'}},required:['path'],additionalProperties:false}}},
  {type:'function',function:{name:'bash',parameters:{type:'object',properties:{command:{type:'string'},timeout_ms:{type:'integer'}},required:['command'],additionalProperties:false}}},
]
const nativeInput = {target_file:'scratch/obsolete.txt'}
const call = (name, input=nativeInput, id='rejected-native') => ({content:{type:'FUNCTION_CALL_END',detail:{toolUse:[{id,name,input}]}}})
const done = {content:{type:'ANSWER',detail:{end:true}}}
const answer = text => [{content:{type:'ANSWER',detail:{delta:text,end:true}}}]
const toolBlock = (body, name, args) => {
  const marker = body.systemReminder.match(/<\|MAGPIE_TOOL_CALLS:([\w-]+)\|>/)
  assert.ok(marker)
  return answer(marker[0] + JSON.stringify([{name,arguments:args}]) + '<|/MAGPIE_TOOL_CALLS:' + marker[1] + '|>')
}
const sse = events => new Response(events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}})

async function fixture(replies) {
  const calls=[]
  const hooks=await ComateAuthPlugin({}, {fetchImpl:async(url,init)=>{
    assert.equal(new URL(url).origin,'https://comate.baidu.com')
    const body=JSON.parse(init.body);calls.push({url,body,signal:init.signal})
    if(url.endsWith('/conversation'))return Response.json({code:0,data:{id:calls.filter(call=>call.url.endsWith('/conversation')).length}})
    if(url.endsWith('/task'))return Response.json({code:0,data:{taskId:calls.filter(call=>call.url.endsWith('/task')).length}})
    if(url.endsWith('/upload'))return Response.json({code:0,data:{id:3,url:'https://comate.baidu.com/synthetic-image'}})
    const index=calls.filter(call=>call.url.endsWith('/execute')).length-1
    const value=await replies[index]?.(body,init)
    assert.ok(value,'unexpected additional cloud execute')
    return value instanceof Response?value:sse(value)
  }})
  const loader=await hooks.auth.loader(async()=>({type:'api',key:'synthetic-license'}))
  const request=(messages=[{role:'user',content:'Inspect scratch'}],extra={},signal)=>loader.fetch('https://unused/v1/chat/completions',{
    headers:{'x-magpie-comate-session':'recovery-fixture'},signal,
    body:JSON.stringify({model:'synthetic',messages,tools,...extra}),
  })
  return {request,calls,executions:()=>calls.filter(call=>call.url.endsWith('/execute')).map(call=>call.body)}
}

async function message(response,stream) {
  assert.equal(response.status,200)
  if(!stream)return (await response.json()).choices[0].message
  const text=await response.text(),frames=text.split('\n').filter(line=>line.startsWith('data: ')).map(line=>line.slice(6))
  assert.equal(frames.filter(frame=>frame==='[DONE]').length,1)
  const events=frames.filter(frame=>frame!=='[DONE]').map(JSON.parse)
  assert.ok(events.every(event=>!event.error&&(event.choices?.length||event.usage)),'successful strict OpenAI stream has only choices/usage events')
  assert.equal(events.filter(event=>event.usage).length,1)
  const deltas=events.flatMap(event=>event.choices?.[0]?.delta?.tool_calls??[])
  return {role:'assistant',tool_calls:deltas.length?[{...deltas[0],function:{...deltas[0].function,arguments:deltas.map(delta=>delta.function.arguments??'').join('')}}]:undefined,content:events.map(event=>event.choices?.[0]?.delta?.content??'').join('')}
}

async function failure(response,stream,pattern) {
  assert.equal(response.status,stream?200:502)
  const text=await response.text();assert.match(text,pattern)
  if(stream) {
    const events=text.split('\n').filter(line=>line.startsWith('data: {')).map(line=>JSON.parse(line.slice(6)))
    assert.equal(events.filter(event=>event.error).length,1)
    assert.ok(events.every(event=>!event.usage&&!event.choices?.some(choice=>choice.finish_reason)))
    assert.equal(text.split('data: [DONE]').length-1,1)
  }
}

for(const stream of [false,true])for(const isError of [false,true])test(`unknown delete_file becomes one real validation failure, then only an offered read reaches client (stream=${stream}, clientError=${isError})`,async()=>{
  const f=await fixture([
    ()=>[call('delete_file'),done],
    ()=>[call('read_file',{target_file:'scratch/keep.txt'},'accepted-native'),done],
    ()=>answer('continued from the actual client result'),
  ])
  const messages=[{role:'user',content:'Inspect scratch'}]
  const first=await message(await f.request(messages,{stream}),stream)
  assert.equal(first.tool_calls.length,1);const clientCall=first.tool_calls[0]
  assert.equal(clientCall.function.name,'read');assert.deepEqual(JSON.parse(clientCall.function.arguments),{path:'scratch/keep.txt'})
  const [initial,corrected]=f.executions()
  assert.deepEqual(corrected.toolUseResults,[{id:'rejected-native',name:'delete_file',params:nativeInput,success:false,message:corrected.toolUseResults[0].message}])
  assert.match(corrected.toolUseResults[0].message,/Validation rejected this call before execution; no client tool ran/)
  assert.match(corrected.toolUseResults[0].message,/Available client function names: \["bash","read"\]/)
  assert.equal(corrected.query,'');assert.deepEqual(corrected.contexts,[]);assert.equal(corrected.isFirstQuery,false);assert.equal(corrected.isUserQuery,false)
  assert.equal(corrected.conversationId,initial.conversationId);assert.equal(corrected.taskId,initial.taskId);assert.deepEqual(corrected.tools,initial.tools)
  assert.deepEqual(corrected.tools.map(tool=>tool.function.name),['read','bash'])
  messages.push(first,{role:'tool',tool_call_id:clientCall.id,content:'actual client boundary result',isError})
  await message(await f.request(messages,{stream}),stream)
  assert.deepEqual(f.executions()[2].toolUseResults,[{id:'accepted-native',name:'read_file',params:{target_file:'scratch/keep.txt'},success:!isError,message:'actual client boundary result'}])
  assert.equal(f.calls.filter(call=>call.url.endsWith('/task')).length,1)
})

for(const stream of [false,true])test(`a repeated unoffered function fails after exactly one correction (stream=${stream})`,async()=>{
  const f=await fixture([()=>[call('delete_file'),done],()=>[call('delete_file'),done]])
  await failure(await f.request(undefined,{stream}),stream,/client did not offer: delete_file/)
  assert.equal(f.executions().length,2)
})

for(const stream of [false,true])test(`native glob_path may be corrected to a declared find without guessing glob-to-find semantics (stream=${stream})`,async()=>{
  const find={type:'function',function:{name:'find',parameters:{type:'object',properties:{path:{type:'string'},pattern:{type:'string'},max_depth:{type:'integer'}},additionalProperties:false}}}
  const native={target_directory:'scratch',glob_pattern:'**/*.txt'}
  const correctedInput={path:'scratch',pattern:'*.txt',max_depth:2}
  const f=await fixture([()=>[call('glob_path',native),done],()=>[call('find',correctedInput,'accepted-find'),done]])
  const result=await message(await f.request(undefined,{stream,tools:[...tools,find]}),stream)
  assert.equal(result.tool_calls[0].function.name,'find')
  assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments),correctedInput)
  const correction=f.executions()[1]
  assert.equal(correction.toolUseResults[0].name,'glob_path')
  assert.deepEqual(correction.toolUseResults[0].params,native)
  assert.equal(correction.toolUseResults[0].success,false)
  assert.deepEqual(correction.tools.map(tool=>tool.function.name),['read','bash','find'])
})

for(const [label,events,extra] of [
  ['none',[call('delete_file'),done],{tool_choice:'none'}],
  ['no tools',[call('delete_file'),done],{tools:[]}],
  ['incomplete cloud turn',[call('delete_file')],{}],
  ['native server execution',[{content:{type:'TOOL',detail:{}}}],{}],
  ['parallel violation',[call('delete_file',nativeInput,'a'),call('unknown_tool',{},'b'),done],{parallel_tool_calls:false}],
])test(`${label} remains an explicit error without a correction or client execution`,async()=>{
  const f=await fixture([()=>events]);await failure(await f.request(undefined,{stream:true,...extra}),true,/error/);assert.equal(f.executions().length,1)
})

test('a repeated mixed batch fails after one correction without leaking the valid pending call',async()=>{
  const batch=()=>[call('read',{path:'scratch/keep.txt'},'valid'),call('delete_file'),done]
  const f=await fixture([batch,batch])
  const response=await f.request(undefined,{stream:true}),raw=await response.text()
  assert.match(raw,/client did not offer: delete_file/)
  assert.ok(!raw.includes('"tool_calls"'))
  assert.equal(f.executions().length,2)
  assert.deepEqual(f.executions()[1].toolUseResults.map(result=>[result.id,result.success]),[['valid',false],['rejected-native',false]])
})

test('a persistently missing required read argument remains a named failure after bounded recovery',async()=>{
  const invalid=()=>[call('read',{},'invalid-arguments'),done]
  const f=await fixture([invalid,invalid,invalid,invalid])
  await failure(await f.request(undefined,{stream:true}),true,/Comate tool.*read.*rejected arguments/)
  assert.equal(f.executions().length,4)
  assert.equal(f.executions()[1].toolUseResults[0].success,false)
})

test('a missing native Bash command is recovered through a text-only client tool request',async()=>{
  const args={command:'./wifi-scenario switched',description:'Exercise the synthetic Wi-Fi transition'}
  const bash={type:'function',function:{name:'bash',parameters:{type:'object',properties:{command:{type:'string'},description:{type:'string'}},required:['command','description'],additionalProperties:false}}}
  const input={command:'  ',current_parameter_status:'description'}
  const f=await fixture([
    ()=>[call('bash',input),done],
    body=>body.tools.length?[call('bash',{},'repeated-empty'),done]:toolBlock(body,'bash',args),
    ()=>answer('actual fixture complete'),
  ])
  const messages=[{role:'user',content:'Execute the synthetic Wi-Fi scenario'}]
  const extra={tools:[bash],stream:true}
  const first=await message(await f.request(messages,extra),true)
  assert.equal(first.tool_calls.length,1)
  const clientCall=first.tool_calls[0]
  assert.equal(clientCall.function.name,'bash')
  assert.deepEqual(JSON.parse(clientCall.function.arguments),args)
  const [initial,correction]=f.executions()
  assert.equal(initial.tools.length,1)
  assert.deepEqual(correction.tools,[])
  assert.equal(correction.taskId,initial.taskId)
  assert.deepEqual(correction.toolUseResults.map(({id,params,success})=>({id,params,success})),[{id:'rejected-native',params:input,success:false}])

  messages.push(first,{role:'tool',tool_call_id:clientCall.id,content:'synthetic fixture result'})
  assert.match((await message(await f.request(messages,extra),true)).content,/actual fixture complete/)
  assert.match(f.executions()[2].query,/synthetic fixture result/)
  assert.deepEqual(f.executions()[2].toolUseResults,[])
})

test('a text correction with a blank shell command still fails before dispatch',async()=>{
  const f=await fixture([()=>[call('bash',{}),done],body=>toolBlock(body,'bash',{command:' '})])
  await failure(await f.request(undefined,{stream:true}),true,/nonempty/)
  assert.equal(f.executions().length,2)
})

test('a valid native Bash correction survives a streamed native start with tools unadvertised',async()=>{
  const command='printf sidechat_fixture'
  const id='native-correction'
  const event=(type,input)=>({content:{type,detail:{toolUse:[{id,name:'bash',input}]}}})
  const f=await fixture([
    ()=>[call('bash',{}),done],
    body=>{
      assert.deepEqual(body.tools,[])
      return [
        event('FUNCTION_CALL_START',{}),
        event('FUNCTION_CALL_PARAMS_APPEND',{command:'printf '}),
        event('FUNCTION_CALL_PARAMS_APPEND',{command:'sidechat_fixture'}),
        event('FUNCTION_CALL_END',{}),
        done,
      ]
    },
    ()=>answer('observed real client result'),
  ])
  const messages=[{role:'user',content:'Execute the synthetic Sidechat fixture'}]
  const first=await message(await f.request(messages,{stream:true}),true)
  assert.equal(first.tool_calls.length,1)
  const tool=first.tool_calls[0]
  assert.equal(tool.function.name,'bash')
  assert.deepEqual(JSON.parse(tool.function.arguments),{command})
  messages.push(first,{role:'tool',tool_call_id:tool.id,content:'actual client result'})
  await message(await f.request(messages,{stream:true}),true)
  assert.deepEqual(f.executions()[2].toolUseResults,[{id,name:'bash',params:{command},success:true,message:'actual client result'}])
  assert.equal(f.calls.filter(call=>call.url.endsWith('/task')).length,1)
})

test('a second missing native command requests one final explicit correction without replaying older feedback',async()=>{
  const args={command:'printf sidechat_fixture'}
  const f=await fixture([
    ()=>[call('bash',{}),done],
    ()=>[call('bash',{command:' '},'second-rejected'),done],
    body=>{
      assert.deepEqual(body.tools,[])
      assert.deepEqual(body.contexts,[])
      assert.equal(body.isUserQuery,true)
      assert.match(JSON.parse(body.query).content,/last call was missing required arguments/)
      assert.deepEqual(body.toolUseResults.map(({id,params,success})=>({id,params,success})),[
        {id:'second-rejected',params:{command:' '},success:false},
      ])
      return toolBlock(body,'bash',args)
    },
  ])
  const msg=await message(await f.request(undefined,{stream:true}),true)
  assert.equal(msg.tool_calls.length,1)
  assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments),args)
  assert.equal(f.executions().length,3)
})

test('four missing native commands exhaust recovery before dispatch',async()=>{
  const f=await fixture(['initial','correction','last','fresh'].map(id=>()=>[call('bash',{},id),done]))
  await failure(await f.request(undefined,{stream:true}),true,/requires a nonempty command/)
  assert.equal(f.executions().length,4)
  assert.equal(f.calls.filter(call=>call.url.endsWith('/task')).length,2)
  assert.deepEqual(f.executions()[3].toolUseResults,[])
})

const connectTimeout = (runtime = 'bun') => runtime === 'node'
  ? new TypeError('fetch failed',{cause:Object.assign(new Error('Connect Timeout Error'),{code:'UND_ERR_CONNECT_TIMEOUT'})})
  : Object.assign(new TypeError('ETIMEDOUT: Unable to connect. Is the computer able to access the url?'),{code:'ETIMEDOUT'})

const connectionFailures=[
  ['Bun connect timeout',()=>connectTimeout(),true],
  ['Node connect timeout',()=>connectTimeout('node'),false],
  ['Bun connection refused',()=>Object.assign(new TypeError('ECONNREFUSED: Unable to connect. Is the computer able to access the url?'),{code:'ECONNREFUSED'}),true],
]

for (const [label,connectionError,stream] of connectionFailures) test(`a confirmed ${label} on correction reopens the same task once`,async()=>{
  const args={command:'printf recovered_transport_fixture'}
  const f=await fixture([
    ()=>[call('bash',{},'missing-command'),done],
    ()=>{throw connectionError()},
    body=>toolBlock(body,'bash',args),
  ])
  const msg=await message(await f.request(undefined,{stream}),stream)
  assert.equal(msg.tool_calls.length,1)
  assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments),args)
  const [initial,firstAttempt,reopened]=f.executions()
  assert.equal(f.executions().length,3)
  assert.equal(reopened.taskId,initial.taskId)
  assert.equal(reopened.conversationId,initial.conversationId)
  assert.deepEqual(reopened,firstAttempt)
  assert.deepEqual(reopened.contexts,[])
  assert.deepEqual(reopened.toolUseResults.map(({id,success})=>[id,success]),[['missing-command',false]])
})

test('a persistent correction connection timeout reports the phase and stops after one retry',async()=>{
  const f=await fixture([
    ()=>[call('bash',{},'missing-command'),done],
    ()=>{throw connectTimeout()},
    ()=>{throw connectTimeout()},
    ()=>answer('Next question succeeds after a network failure.'),
  ])
  const response=await f.request(undefined,{stream:false})
  assert.equal(response.status,502)
  const {error}=await response.json()
  const [description,diagnostics]=error.message.split(' [comate_diagnostics=')
  assert.match(description,/connect.*correction/i)
  const info=JSON.parse(diagnostics.slice(0,-1))
  assert.equal(info.execute_attempts,3)
  assert.equal(info.turns.length,1)
  assert.deepEqual(info.correction_transport,{failure:'connect_timeout',retries:1})
  assert.equal(f.executions().length,3)
  const next=await message(await f.request([{role:'user',content:'Next question'}],{stream:false}),false)
  assert.equal(next.content,'Next question succeeds after a network failure.')
})

test('a correction timeout with unknown delivery status does not replay the request',async()=>{
  const f=await fixture([
    ()=>[call('bash',{},'missing-command'),done],
    ()=>{throw new TypeError('fetch failed',{cause:Object.assign(new Error('Headers Timeout Error'),{code:'UND_ERR_HEADERS_TIMEOUT'})})},
  ])
  await failure(await f.request(undefined,{stream:false}),false,/fetch failed/)
  assert.equal(f.executions().length,2)
})

for (const stream of [false,true]) test(`repeated native command omissions restart once and keep the client continuation (stream=${stream})`,async()=>{
  const previousArgs={path:'scratch/previous.txt'}
  const args={command:'printf fresh_recovery'}
  const f=await fixture([
    ()=>[call('read',previousArgs,'previous-read'),done],
    ...['missing-1','missing-2','missing-3'].map(id=>()=>[call('bash',{current_parameter_status:'description'},id),done]),
    body=>{
      assert.equal(body.isFirstQuery,true)
      assert.equal(body.isUserQuery,true)
      assert.deepEqual(body.tools,[])
      assert.deepEqual(body.contexts,[])
      assert.deepEqual(body.toolUseResults,[])
      assert.match(body.query,/Synthetic latest request/)
      assert.match(body.query,/previous actual tool result/)
      assert.doesNotMatch(body.query,/missing-[123]/)
      const start=body.systemReminder.match(/<\|MAGPIE_TOOL_CALLS:[\w-]+\|>/)[0]
      return answer(start+JSON.stringify([{name:'bash',arguments:args}]))
    },
    body=>{
      assert.deepEqual(body.toolUseResults,[])
      assert.match(body.query,/new actual client result/)
      assert.doesNotMatch(body.query,/previous actual tool result/)
      return answer('continued on the fresh task')
    },
  ])
  const messages=[{role:'user',content:'Inspect a synthetic file'}]
  const previous=await message(await f.request(messages,{stream}),stream)
  messages.push(previous,{role:'tool',tool_call_id:previous.tool_calls[0].id,content:'previous actual tool result'},{role:'user',content:'Synthetic latest request'})
  const recovered=await message(await f.request(messages,{stream}),stream)
  assert.equal(recovered.tool_calls.length,1)
  assert.deepEqual(JSON.parse(recovered.tool_calls[0].function.arguments),args)
  const [original,first,second,third,fresh]=f.executions()
  assert.deepEqual(first.toolUseResults.map(item=>item.id),['previous-read'])
  assert.ok([first,second,third].every(body=>body.taskId===original.taskId))
  assert.notEqual(fresh.taskId,original.taskId)
  assert.notEqual(fresh.conversationId,original.conversationId)
  messages.push(recovered,{role:'tool',tool_call_id:recovered.tool_calls[0].id,content:'new actual client result'})
  assert.equal((await message(await f.request(messages,{stream}),stream)).content,'continued on the fresh task')
  assert.equal(f.executions()[5].taskId,fresh.taskId)
})

const rejectedClosingMarker = () => answer('Rejected draft <|/MAGPIE_TOOL_CALLS:old-request|>')

for (const stream of [false,true]) test(`a format retry that returns missing native arguments can still start a fresh final attempt (stream=${stream})`,async()=>{
  const args={command:'printf mixed_recovery_fixture'}
  const f=await fixture([
    ()=>[call('bash',{current_parameter_status:'description'},'first-missing'),done],
    rejectedClosingMarker,
    ()=>[call('bash',{current_parameter_status:'description'},'last-missing'),done],
    body=>{
      assert.equal(body.isFirstQuery,true)
      assert.deepEqual(body.tools,[])
      assert.deepEqual(body.toolUseResults,[])
      assert.match(body.query,/Inspect scratch/)
      assert.doesNotMatch(body.query,/Rejected draft|old-request|first-missing|last-missing/)
      return toolBlock(body,'bash',args)
    },
  ])
  const result=await message(await f.request(undefined,{stream}),stream)
  assert.equal(result.tool_calls.length,1)
  assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments),args)
  assert.doesNotMatch(result.content??'',/Rejected draft|old-request/)
  const [initial,correction,regeneration,fresh]=f.executions()
  assert.equal(f.executions().length,4)
  assert.equal(correction.taskId,initial.taskId)
  assert.equal(regeneration.taskId,initial.taskId)
  assert.deepEqual(regeneration.toolUseResults,[])
  assert.notEqual(fresh.taskId,initial.taskId)
})

for (const stream of [false,true]) test(`visible commentary does not strand a repeatedly incomplete read call (stream=${stream})`,async()=>{
  const commentary='我先看一下这个文件，再根据读到的内容继续。'
  const visible={content:{type:'ANSWER',detail:{delta:commentary}}}
  const read={type:'function',function:{name:'read',parameters:{type:'object',properties:{file_path:{type:'string'}},required:['file_path'],additionalProperties:false}}}
  const args={file_path:'scratch/fixture.txt'}
  const missing=id=>call('read',{current_parameter_status:'file_path'},id)
  const messages=[{role:'user',content:'读取 scratch/fixture.txt 并回报内容。'}]
  const f=await fixture([
    ()=>[visible,missing('initial-missing-path'),done],
    ()=>[missing('correction-missing-path'),done],
    ()=>[missing('argument-retry-missing-path'),done],
    body=>{
      assert.equal(body.isFirstQuery,true)
      assert.deepEqual(body.tools,[])
      assert.deepEqual(body.toolUseResults,[])
      assert.match(body.query,/scratch\/fixture\.txt/)
      assert.match(body.systemReminder,/already received/)
      assert.doesNotMatch(body.query,/initial-missing-path|correction-missing-path|argument-retry-missing-path/)
      const [block]=toolBlock(body,'read',args)
      return answer(commentary+'\n'+block.content.detail.delta)
    },
    body=>{
      assert.equal(body.taskId,f.executions()[3].taskId)
      assert.deepEqual(body.toolUseResults,[])
      assert.match(body.query,/ACTUAL_READ_RESULT/)
      return answer('读取完成。')
    },
  ])
  const extra={tools:[read],stream}
  const result=await message(await f.request(messages,extra),stream)
  assert.equal(result.content,commentary)
  assert.equal(result.tool_calls.length,1)
  assert.equal(result.tool_calls[0].function.name,'read')
  assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments),args)
  const executions=f.executions()
  assert.equal(executions.length,4)
  assert.ok(executions.slice(0,3).every(body=>body.taskId===executions[0].taskId))
  assert.notEqual(executions[3].taskId,executions[0].taskId)
  messages.push(result,{role:'tool',tool_call_id:result.tool_calls[0].id,content:'ACTUAL_READ_RESULT'})
  assert.equal((await message(await f.request(messages,extra),stream)).content,'读取完成。')
})

for (const stream of [false,true]) test(`correction can recover a missing command after two other native validation errors (stream=${stream})`,async()=>{
  const args={command:'printf recovery_fixture'}
  const f=await fixture([
    ()=>[call('bash',{unsupported_option:true},'first-invalid'),call('bash',{unsupported_option:false},'second-invalid'),done],
    body=>{
      assert.equal(body.tools.length,tools.length)
      assert.deepEqual(body.toolUseResults.map(({id,success})=>[id,success]),[['first-invalid',false],['second-invalid',false]])
      assert.ok(body.toolUseResults.every(result=>result.message.includes('unsupported options')))
      return [call('bash',{current_parameter_status:'description'},'correction-missing-command'),done]
    },
    body=>{
      assert.deepEqual(body.tools,[])
      assert.deepEqual(body.contexts,[])
      assert.deepEqual(body.toolUseResults.map(({id,success})=>[id,success]),[['correction-missing-command',false]])
      assert.match(JSON.parse(body.query).content,/last call was missing required arguments/)
      assert.ok(!body.query.includes('Inspect scratch'))
      return toolBlock(body,'bash',args)
    },
  ])
  const result=await message(await f.request(undefined,{stream}),stream)
  assert.equal(result.tool_calls.length,1)
  assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments),args)
  const executions=f.executions()
  assert.equal(executions.length,3)
  assert.ok(executions.every(body=>body.taskId===executions[0].taskId&&body.conversationId===executions[0].conversationId))
})

const reasoningOnly = () => [
  {content:{type:'ANSWER',detail:{reasoningDelta:'synthetic private reasoning'}}},
  done,
]

for (const stream of [false,true]) test(`a reasoning-only argument retry uses the last same-task execute (stream=${stream})`, async()=>{
  const args={command:'printf recovered_fixture'}
  const f=await fixture([
    ()=>[call('bash',{},'initial-missing'),done],
    ()=>[call('bash',{command:' '},'correction-missing'),done],
    reasoningOnly,
    body=>{
      assert.deepEqual(body.tools,[])
      assert.deepEqual(body.contexts,[])
      assert.deepEqual(body.toolUseResults,[])
      assert.equal(body.isFirstQuery,false)
      assert.equal(body.isUserQuery,true)
      const feedback=JSON.parse(body.query).content
      assert.match(feedback,/ended without an answer or tool call/)
      assert.ok(!feedback.includes('synthetic private reasoning'))
      assert.ok(!feedback.includes('Inspect scratch'))
      const start=body.systemReminder.match(/<\|MAGPIE_TOOL_CALLS:[\w-]+\|>/)[0]
      return answer(start+JSON.stringify([{name:'bash',arguments:args}]))
    },
  ])
  const result=await message(await f.request(undefined,{stream}),stream)
  assert.equal(result.tool_calls.length,1)
  assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments),args)
  const executions=f.executions()
  assert.equal(executions.length,4)
  assert.ok(executions.every(body=>body.taskId===executions[0].taskId&&body.conversationId===executions[0].conversationId))
})

test('a second reasoning-only terminal response exhausts recovery and releases the session for the next question',async()=>{
  const f=await fixture([
    ()=>[call('bash',{},'initial-missing'),done],
    ()=>[call('bash',{command:' '},'correction-missing'),done],
    reasoningOnly,
    reasoningOnly,
    ()=>answer('next question answered'),
  ])
  const response=await f.request(undefined,{stream:true})
  const wire=await response.text()
  assert.match(wire,/completed without an answer or tool call/)
  assert.doesNotMatch(wire,/"tool_calls"/)
  assert.equal(f.executions().length,4)
  const next=await message(await f.request([{role:'user',content:'Next question'}]),false)
  assert.equal(next.content,'next question answered')
  assert.notEqual(f.executions()[4].taskId,f.executions()[0].taskId)
})

const incompleteShellCorrection=body=>{
  const marker=body.systemReminder.match(/<\|MAGPIE_TOOL_CALLS:[\w-]+\|>/)[0]
  return answer(marker+'[{"name":"bash","arguments":{"command":"printf incomplete')
}

test('an incomplete text block after two missing commands is regenerated in the same task with terminal JSON',async()=>{
  const args={command:'printf compact_fixture'}
  const f=await fixture([
    ()=>[call('bash',{},'initial-missing'),done],
    ()=>[call('bash',{command:' '},'correction-missing'),done],
    incompleteShellCorrection,
    body=>{
      assert.deepEqual(body.tools,[])
      assert.deepEqual(body.toolUseResults,[])
      assert.deepEqual(body.contexts,[])
      assert.equal(body.isUserQuery,true)
      assert.equal(body.isFirstQuery,false)
      assert.match(JSON.parse(body.query).content,/incomplete tool-call block/)
      assert.ok(!body.query.includes('printf incomplete'))
      const start=body.systemReminder.match(/<\|MAGPIE_TOOL_CALLS:[\w-]+\|>/)[0]
      return answer(start+JSON.stringify([{name:'bash',arguments:args}]))
    },
    ()=>answer('actual result received'),
  ])
  const messages=[{role:'user',content:'Execute a local synthetic command'}]
  const first=await message(await f.request(messages,{stream:true}),true)
  assert.equal(first.tool_calls.length,1)
  const tool=first.tool_calls[0]
  assert.deepEqual(JSON.parse(tool.function.arguments),args)
  assert.equal(f.executions().length,4)
  assert.equal(f.executions()[3].taskId,f.executions()[0].taskId)
  assert.equal(f.executions()[3].conversationId,f.executions()[0].conversationId)
  messages.push(first,{role:'tool',tool_call_id:tool.id,content:'actual local result'})
  assert.match((await message(await f.request(messages,{stream:true}),true)).content,/actual result received/)
  assert.equal(f.executions()[4].toolUseResults.length,0)
  assert.match(f.executions()[4].query,/actual local result/)
  assert.equal(f.executions()[4].taskId,f.executions()[0].taskId)
  assert.match(f.executions()[4].query,/"role":"assistant".*"tool_calls"/)
})

test('a second incomplete shell correction fails atomically after four executes',async()=>{
  const f=await fixture([
    ()=>[call('bash',{},'initial-missing'),done],
    ()=>[call('bash',{},'correction-missing'),done],
    incompleteShellCorrection,
    incompleteShellCorrection,
  ])
  await failure(await f.request(undefined,{stream:true}),true,/incomplete tool call block \(format regeneration budget exhausted\)/)
  assert.equal(f.executions().length,4)
  assert.equal(f.executions()[3].taskId,f.executions()[2].taskId)
  assert.equal(f.calls.filter(entry=>entry.url.endsWith('/task')).length,1)
})

test('conflicting native commands retain the existing correction and never execute',async()=>{
  const events=()=>[call('bash',{command:'printf left',cmd:'printf right'}),done]
  const f=await fixture([events,events])
  await failure(await f.request(undefined,{stream:true}),true,/unambiguous command/)
  assert.deepEqual(f.executions()[1].tools,f.executions()[0].tools)
})

test('named tool selection remains enforced after correction',async()=>{
  const f=await fixture([()=>[call('delete_file'),done],()=>[call('bash',{command:'printf synthetic'},'wrong-name'),done]])
  await failure(await f.request(undefined,{stream:true,tool_choice:{type:'function',function:{name:'read'}}}),true,/does not match tool_choice/)
  assert.match(f.executions()[1].toolUseResults[0].message,/Available client function names: \["read"\]/)
})

test('auto choice may honestly explain unavailable capability, while required still requires a valid call',async()=>{
  const f=await fixture([()=>[call('delete_file'),done],()=>answer('No file was deleted; this operation is unavailable.')])
  assert.match((await message(await f.request(undefined,{stream:true}),true)).content,/No file was deleted/)
  const required=await fixture([()=>[call('delete_file'),done],()=>answer('I cannot perform this operation')])
  await failure(await required.request(undefined,{stream:true,tool_choice:'required'}),true,/required tool call/)
})

test('cloud failures during correction are not retried or turned into success',async()=>{
  const f=await fixture([()=>[call('delete_file'),done],()=>new Response('',{status:500})])
  await failure(await f.request(undefined,{stream:true}),true,/Comate cloud HTTP 500/)
  assert.equal(f.executions().length,2)
})

test('correction never replays previous actual tool results or reuploads input images',async()=>{
  const f=await fixture([
    ()=>[call('read',{path:'scratch/keep.txt'},'first-read'),done],
    ()=>[call('delete_file'),done],
    ()=>answer('No file was deleted'),
  ])
  const messages=[{role:'user',content:[{type:'text',text:'Inspect scratch'},{type:'image_url',image_url:{url:'data:image/png;base64,aW1hZ2U='}}]}]
  const first=await message(await f.request(messages),false)
  messages.push(first,{role:'tool',tool_call_id:first.tool_calls[0].id,content:'actual previous read'})
  await message(await f.request(messages,{stream:true}),true)
  assert.equal(f.executions()[1].toolUseResults[0].message,'actual previous read')
  assert.deepEqual(f.executions()[2].toolUseResults.map(result=>result.name),['delete_file'])
  assert.deepEqual(f.executions()[2].contexts,[]);assert.equal(f.executions()[2].query,'')
  assert.equal(f.calls.filter(call=>call.url.endsWith('/upload')).length,1)
})

test('ordinary successful streams make no correction request',async()=>{
  const f=await fixture([()=>answer('ordinary success')])
  assert.equal((await message(await f.request(undefined,{stream:true}),true)).content,'ordinary success')
  assert.equal(f.executions().length,1)
})

test('failed correction evicts native state and releases the session for a fresh request',async()=>{
  const f=await fixture([()=>[call('delete_file'),done],()=>[call('delete_file'),done],()=>answer('fresh request')])
  await failure(await f.request(undefined,{stream:true}),true,/delete_file/)
  assert.equal((await message(await f.request(undefined,{stream:true}),true)).content,'fresh request')
  assert.equal(f.executions()[2].isFirstQuery,true)
  assert.equal(f.calls.filter(call=>call.url.endsWith('/task')).length,2)
})

test('client cancellation aborts the in-flight correction and never starts another attempt',async()=>{
  let entered,signal
  const ready=new Promise(resolve=>{entered=resolve})
  const f=await fixture([
    ()=>[call('delete_file'),done],
    (_,init)=>new Promise((resolve,reject)=>{
      signal=init.signal;entered()
      signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true})
    }),
    ()=>answer('fresh after cancellation'),
  ])
  const response=await f.request(undefined,{stream:true}),reader=response.body.getReader()
  await reader.read()
  const pending=reader.read().catch(()=>{})
  await ready;await reader.cancel();await pending
  assert.equal(signal.aborted,true);assert.equal(f.executions().length,2)
  assert.equal((await message(await f.request(undefined,{stream:true}),true)).content,'fresh after cancellation')
  assert.equal(f.executions()[2].isFirstQuery,true)
})

for(const [name,key] of [['grep','pattern'],['lookup_record','recordId']]) {
  const schema={type:'function',function:{name,parameters:{type:'object',properties:{[key]:{type:'string'}},required:[key],additionalProperties:false}}}
  test(name+' assembles both frame families, keyed calls, merges and the terminal suffix',async()=>{
    const event=(type,input)=>({content:{type,detail:{toolUse:{item:{id:'partial',name,input}}}}})
    const f=await fixture([()=>[event('TOOL_CALL_START',{}),event('TOOL_CALL_PARAMS_MERGE',{[key]:'wrong'}),event('FUNCTION_CALL_PARAMS_MERGE',{[key]:'fi'}),event('TOOL_CALL_PARAMS_APPEND',{[key]:'xt'}),event('FUNCTION_CALL_END',{[key]:'ure'}),done]])
    const msg=await message(await f.request(undefined,{tools:[schema],stream:true}),true)
    assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments),{[key]:'fixture'})
    assert.equal(f.executions().length,1)
  })
  test(name+' recovers repeated missing required arguments using the caller schema',async()=>{
    const args={[key]:'fixture'}
    const f=await fixture([()=>[call(name,{},'first'),done],()=>[call(name,{},'next'),done],body=>{
      assert.equal(body.toolUseResults.length,1)
      assert.equal(body.toolUseResults[0].id,'next')
      assert.equal(body.toolUseResults[0].success,false)
      return toolBlock(body,name,args)
    }])
    const msg=await message(await f.request(undefined,{tools:[schema],stream:true}),true)
    assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments),args)
    assert.equal(f.executions().length,3)
  })
}

for (const stream of [false,true]) test('a stale protocol block is regenerated and never exposed as an answer (stream='+stream+')', async()=>{
  const jobTool={type:'function',function:{name:'job_output',parameters:{type:'object',properties:{job_id:{type:'string'}},required:['job_id'],additionalProperties:false}}}
  const stale='<|MAGPIE_TOOL_CALLS:previous|>[{"name":"job_output","arguments":{"job_id":"stale-id"}}]<|/MAGPIE_TOOL_CALLS:previous|>'
  const f=await fixture([
    ()=>[{content:{type:'ANSWER',detail:{delta:stale.slice(0,13)}}},...answer(stale.slice(13))],
    body=>{
      assert.deepEqual(body.toolUseResults,[])
      assert.deepEqual(body.contexts,[])
      assert.match(JSON.parse(body.query).content,/invalid request marker/)
      assert.ok(!body.query.includes('stale-id'))
      return toolBlock(body,'job_output',{job_id:'fresh-id'})
    },
  ])
  const result=await message(await f.request(undefined,{stream,tools:[jobTool]}),stream)
  assert.equal(result.tool_calls.length,1)
  assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments),{job_id:'fresh-id'})
  assert.ok(!result.content?.includes('MAGPIE_TOOL_CALLS'))
  assert.equal(f.executions().length,2)
})

test('a tool block with tools disabled is replaced only with prose',async()=>{
  const stale='<|MAGPIE_TOOL_CALLS:previous|>[{"name":"read","arguments":{"path":"stale.txt"}}]<|/MAGPIE_TOOL_CALLS:previous|>'
  const f=await fixture([()=>answer(stale),body=>{
    assert.deepEqual(body.tools,[])
    assert.match(body.systemReminder,/Do not call any function/)
    return answer('ordinary replacement')
  }])
  const result=await message(await f.request(undefined,{stream:true,tool_choice:'none'}),true)
  assert.equal(result.tool_calls,undefined)
  assert.equal(result.content,'ordinary replacement')
})

test('a repeated stale marker ends with an error without exposing the block',async()=>{
  const stale='<|MAGPIE_TOOL_CALLS:obsolete|>[{"name":"read","arguments":{"path":"hidden-fixture"}}]<|/MAGPIE_TOOL_CALLS:obsolete|>'
  const f=await fixture([()=>answer(stale),()=>answer(stale)])
  const raw=await (await f.request(undefined,{stream:true})).text()
  assert.match(raw,/invalid request marker/)
  assert.doesNotMatch(raw,/hidden-fixture|MAGPIE_TOOL_CALLS|"tool_calls"/)
  assert.equal(f.executions().length,2)
})

test('a missing argument in a parallel batch can recover when the next attempt is also missing',async()=>{
  const f=await fixture([
    ()=>[{content:{type:'ANSWER',detail:{delta:'Checking the fixtures. '}}},call('read',{path:'held.txt'},'held'),call('bash',{},'missing'),done],
    body=>{
      assert.deepEqual(body.toolUseResults.map(result=>[result.id,result.success]),[['held',false],['missing',false]])
      return [call('bash',{},'missing-again'),done]
    },
    body=>{
      assert.deepEqual(body.toolUseResults.map(result=>[result.id,result.success]),[['missing-again',false]])
      return toolBlock(body,'bash',{command:'printf complete'})
    },
  ])
  const first=await message(await f.request(undefined,{stream:true,max_completion_tokens:128000}),true)
  assert.equal(first.tool_calls.length,1)
  assert.equal(first.tool_calls[0].function.name,'bash')
  assert.deepEqual(JSON.parse(first.tool_calls[0].function.arguments),{command:'printf complete'})
  assert.equal(f.executions().length,3)
})

for (const stream of [false,true]) test('three missing calls recover in the original task without replaying a tool result (stream='+stream+')',async()=>{
  const args={command:'printf verified'}
  const f=await fixture([
    ()=>[call('read',{path:'fixture.txt'},'client-read'),done],
    ...['empty-1','empty-2','empty-3'].map(id=>()=>[call('bash',{},id),done]),
    body=>{
      assert.equal(body.isFirstQuery,false)
      assert.equal(body.isUserQuery,true)
      assert.deepEqual(body.tools,[])
      assert.deepEqual(body.toolUseResults.map(entry=>entry.id),['empty-3'])
      assert.deepEqual(body.contexts,[])
      assert.doesNotMatch(body.query,/actual fixture result|client-read|aW1hZ2U=/)
      return [call('bash',args,'new-task-bash'),done]
    },
    body=>{
      assert.equal(body.taskId,f.executions()[4].taskId)
      assert.deepEqual(body.toolUseResults.map(entry=>entry.id),['new-task-bash'])
      return answer('finished')
    },
  ])
  const messages=[{role:'user',content:[{type:'text',text:'Inspect scratch'}, {type:'image_url',image_url:{url:'data:image/png;base64,aW1hZ2U='}}]}]
  const read=await message(await f.request(messages,{stream}),stream)
  messages.push(read,{role:'tool',tool_call_id:read.tool_calls[0].id,content:'actual fixture result'})
  const next=await message(await f.request(messages,{stream,max_completion_tokens:128000}),stream)
  assert.equal(next.tool_calls.length,1)
  assert.deepEqual(JSON.parse(next.tool_calls[0].function.arguments),args)
  const runs=f.executions()
  assert.equal(runs.length,5)
  assert.deepEqual(runs.map(body=>body.taskId),[1,1,1,1,1])
  assert.deepEqual(runs.map(body=>body.conversationId),[1,1,1,1,1])
  assert.equal(f.calls.filter(entry=>entry.url.endsWith('/task')).length,1)
  messages.push(next,{role:'tool',tool_call_id:next.tool_calls[0].id,content:'verified'})
  assert.match((await message(await f.request(messages,{stream}),stream)).content,/finished/)
})

test('same-task recovery preserves required tool choice without repeating attachments',async()=>{
  const command='printf verified'
  const f=await fixture([
    ...['initial','correction','last'].map(id=>()=>[call('bash',{},id),done]),
    body=>toolBlock(body,'bash',{command}),
  ])
  const messages=[{role:'user',content:[{type:'text',text:'Inspect scratch'}, {type:'image_url',image_url:{url:'data:image/png;base64,aW1hZ2U='}}]}]
  const choice={type:'function',function:{name:'bash'}}
  const next=await message(await f.request(messages,{stream:true,tool_choice:choice}),true)
  assert.deepEqual(JSON.parse(next.tool_calls[0].function.arguments),{command})
  assert.deepEqual(f.executions()[3].contexts,[])
  assert.equal(f.calls.filter(entry=>entry.url.endsWith('/upload')).length,1)
  assert.equal(f.calls.filter(entry=>entry.url.endsWith('/task')).length,1)
})

test('a mismatched result ID after text recovery stays local',async()=>{
  const f=await fixture([
    ()=>[call('bash',{},'rejected'),done],
    body=>toolBlock(body,'bash',{command:'printf verified'}),
  ])
  const messages=[{role:'user',content:'Run the fixture'}]
  const first=await message(await f.request(messages,{stream:false}),false)
  messages.push(first,{role:'tool',tool_call_id:'unmatched',content:'unverified output'})
  await failure(await f.request(messages,{stream:false}),false,/Tool result ID does not match the pending cloud calls/)
  assert.equal(f.executions().length,2)
  assert.equal(f.calls.filter(entry=>entry.url.endsWith('/task')).length,1)
})
