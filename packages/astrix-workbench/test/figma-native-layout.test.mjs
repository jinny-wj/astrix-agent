import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {prepareFigmaLayout} from '../../../网页端/workbench/server/figma-native-layout.mjs';

const target = {pageId: '0:1', node: {id: '4:2', type: 'FRAME'}};

test('layout builds a real ordered plan and verifies the id and parent of every layer', async () => {
  const nodes = [
    {type: 'FRAME', name: 'Card', width: 300, height: 180, layout: 'vertical', padding: 12, clipsContent: true},
    {type: 'TEXT', name: 'Heading', text: 'Text "quoted"', parentIndex: 0},
    {type: 'ELLIPSE', name: 'Badge', width: 24, height: 24, fill: '#5555FF', parentIndex: 0},
    {type: 'VECTOR', name: 'Icon', path: 'M0 0L20 0L20 20Z', parentIndex: 0},
  ];
  const plan = prepareFigmaLayout({destination: 'selection', nodes}, target);
  const page = {id: '0:1', type: 'PAGE', children: []};
  const frame = {id: '4:2', type: 'FRAME', parent: page};
  const calls = [];
  let sequence = 0;
  const create = type => (options, children) => {
    if (!['FRAME', 'PAGE'].includes(type)) assert.equal(children, undefined);
    const node = {id: '9:' + (++sequence), type, name: options.name, width: options.width, height: options.height};
    for (const child of children ?? []) child.node.parent = node;
    calls.push({type, options});
    return {node};
  };
  const $fig = {
    frame: create('FRAME'), text: create('TEXT'), ellipse: create('ELLIPSE'), vector: create('VECTOR'),
    get: id => {
      assert.equal(id, frame.id);
      return {append: value => {value.node.parent = frame;}};
    },
    async done() {},
  };
  const figma = {
    async getNodeByIdAsync(id) {return id === frame.id ? frame : null;},
    async setCurrentPageAsync(value) {assert.equal(value, page);},
  };
  const result = await runInNewContext('(async()=>{' + plan.code + '})()', {figma, $fig});
  assert.equal(plan.verify(result).nodes.length, 4);
  assert.equal(result.nodes[0].clipsContent, true);
  assert.throws(() => plan.verify({...result, nodes: [{...result.nodes[0], clipsContent:false}, ...result.nodes.slice(1)]}), /未确认/);
  assert.throws(() => plan.verify({...result, nodes: [{...result.nodes[0], width:301}, ...result.nodes.slice(1)]}), /未确认/);
  assert.equal(result.nodes[1].parentId, result.nodes[0].id);
  assert.equal(calls.find(call => call.type === 'TEXT').options.characters, 'Text "quoted"');
  assert.equal(calls.find(call => call.type === 'FRAME').options.layoutMode, 'VERTICAL');
  assert.equal(calls.find(call => call.type === 'VECTOR').options.vectorPaths[0].data, 'M 0 0 L 20 0 L 20 20 Z');
  assert.throws(() => plan.verify({...result, nodes: result.nodes.map((node, index) =>
    index === 2 ? {...node, parentId: '5:7'} : node)}), /未确认/);
});

test('layout rejects unsupported properties, invalid containers and cyclic local component references before write', () => {
  assert.throws(() => prepareFigmaLayout({destination: 'page',
    nodes: [{type: 'RECTANGLE', name: 'Invalid', unknownField: 1}]}, target), /参数有误/);
  assert.throws(() => prepareFigmaLayout({destination: 'page',
    nodes: [{type: 'RECTANGLE', name: 'Invalid', clipsContent: true}]}, target), /只有画框/);
  assert.throws(() => prepareFigmaLayout({destination: 'page',
    nodes: [{type: 'VECTOR', name: 'Invalid path', path: 'M0 0H20V20Z'}]}, target), /矢量路径/);
  assert.throws(() => prepareFigmaLayout({destination: 'selection',
    nodes: [{type: 'RECTANGLE', name: 'Valid'}]}, {...target, node: {id: '4:2', type: 'TEXT'}}), /容器/);
  assert.throws(() => prepareFigmaLayout({destination: 'page', nodes: [
    {type: 'COMPONENT', name: 'First'},
    {type: 'COMPONENT', name: 'Second'},
    {type: 'INSTANCE', name: 'Second under first', parentIndex: 0, componentIndex: 1},
    {type: 'INSTANCE', name: 'First under second', parentIndex: 1, componentIndex: 0},
  ]}, target), /循环依赖/);
});
