import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { inlineLettering, layoutLabels } from './inline-lettering.js'

const notes=['船長，我們現在要去哪裏？','往南走，沿海岸線找個能靠岸的港口。','沙沙','咚！'].map(translation=>({position:'右上',source:'',translation}))

test('inline dialogue and effects share the page without clipping or covering each other',()=>{
  for(const [w,h] of [[720,1350],[340,320],[1200,510],[320,80]]){
    const boxes=layoutLabels(notes,2,w,h,()=>0)
    assert.equal(boxes.length,notes.length)
    assert.deepEqual(boxes.map(b=>b.effect),[false,false,true,true])
    for(const [i,a] of boxes.entries()){
      assert.equal(a.lines.join(''),notes[i].translation)
      assert.ok(a.x>=0&&a.y>=0&&a.w+a.x<=w&&a.h+a.y<=h)
      for(const b of boxes.slice(i+1))assert.ok(a.x+a.w<=b.x||b.x+b.w<=a.x||a.y+a.h<=b.y||b.y+b.h<=a.y)
    }
  }
  const [label]=layoutLabels(notes.slice(0,1),1,850,1000,b=>b.x>400?1:0)
  assert.ok(label.x<=400&&label.y<500)
})

test('inline labels are rendered over the page without resizing or changing the original',async()=>{
  const src=await sharp({create:{width:512,height:800,channels:3,background:'#678'}}).png().toBuffer()
  const input=Buffer.from(src)
  const png=await inlineLettering(input,[...notes,{source:'',position:'右下',translation:'<>&"'}],2)
  const {data,info}=await sharp(png).removeAlpha().raw().toBuffer({resolveWithObject:true})
  assert.equal(info.width,512);assert.equal(info.height,800)
  assert.ok(data.some(v=>v<70)&&data.some(v=>v>240))
  assert.deepEqual([...data.subarray(0,3)],[102,119,136])
  assert.deepEqual(src,input)
})
