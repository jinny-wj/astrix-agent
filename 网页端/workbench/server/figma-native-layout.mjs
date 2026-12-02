const methods = {
  PAGE: 'page',
  SECTION: 'section',
  FRAME: 'frame',
  GROUP: 'group',
  COMPONENT: 'component',
  COMPONENT_SET: 'variants',
  INSTANCE: 'instance',
  TEXT: 'text',
  RECTANGLE: 'rectangle',
  ELLIPSE: 'ellipse',
  REGULAR_POLYGON: 'polygon',
  STAR: 'star',
  LINE: 'line',
  VECTOR: 'vector',
  SLICE: 'slice',
  BOOLEAN_OPERATION: 'union',
};
const types = Object.keys(methods);
const childContainers = new Set(['PAGE', 'SECTION', 'FRAME', 'GROUP', 'COMPONENT', 'COMPONENT_SET', 'BOOLEAN_OPERATION']);
export const figmaLayoutContainers = new Set(['SECTION', 'FRAME', 'GROUP', 'COMPONENT']);
const layoutContainers = new Set(['FRAME', 'COMPONENT']);
const shapes = ['RECTANGLE', 'ELLIPSE', 'REGULAR_POLYGON', 'STAR', 'VECTOR', 'BOOLEAN_OPERATION'];
const paintTypes = new Set([...shapes, 'FRAME', 'COMPONENT', 'SECTION', 'TEXT', 'LINE']);
const roundedTypes = new Set([...shapes, 'FRAME', 'COMPONENT'].filter(type => type !== 'ELLIPSE'));
const number = (minimum, maximum) => ({type: 'number', minimum, maximum});
const integer = (minimum, maximum) => ({type: 'integer', minimum, maximum});
const string = (minLength, maxLength) => ({type: 'string', minLength, maxLength});
const choice = (...values) => ({type: 'string', enum: values});
const object = (properties, required) => ({type: 'object', properties, required, additionalProperties: false});
const layerProperties = {
  type: choice(...types),
  name: string(1, 160),
  parentIndex: {...integer(0, 59), description: 'Index of an earlier container. Omit for root layers.'},
  x: number(-100000, 100000), y: number(-100000, 100000),
  width: number(0.01, 100000), height: number(0.01, 100000),
  rotation: number(-180, 180), opacity: number(0, 1),
  fill: {...string(4, 9), description: '#RRGGBB, #RRGGBBAA or none'},
  stroke: {...string(7, 9), description: '#RRGGBB or #RRGGBBAA'},
  strokeWidth: number(0.01, 1000),
  cornerRadius: number(0, 10000),
  clipsContent: {type: 'boolean', description: 'Clip the content to the bounds of this FRAME'},
  text: string(0, 12000), fontSize: number(1, 1000),
  fontFamily: string(1, 80), fontStyle: string(1, 80),
  layout: choice('horizontal', 'vertical'),
  gap: number(0, 10000), padding: number(0, 10000),
  horizontalSizing: choice('FIXED', 'HUG', 'FILL'), verticalSizing: choice('FIXED', 'HUG', 'FILL'),
  align: choice('MIN', 'CENTER', 'MAX'),
  pointCount: integer(3, 60),
  path: {...string(5, 12000), description: 'Figma path data; use absolute M, L, Q, C and Z, e.g. M 0 0 L 20 0 L 20 20 Z'},
  componentIndex: {...integer(0, 59), description: 'Index of an earlier COMPONENT or COMPONENT_SET in this tool call'},
  componentKey: {...string(20, 80), description: 'Authorized Figma library component or component set key'},
  variantProperties: {type: 'array', maxItems: 8, items: object({name: string(1, 80), value: string(1, 80)}, ['name', 'value'])},
  booleanOperation: choice('UNION', 'SUBTRACT', 'INTERSECT', 'EXCLUDE'),
};
const layerSchema = object(layerProperties, ['type', 'name']);
const parameters = object({
  destination: choice('page', 'selection'),
  nodes: {type: 'array', minItems: 1, maxItems: 60, items: layerSchema},
}, ['destination', 'nodes']);
export const createLayoutTool = {
  type: 'function',
  function: {
    name: 'figma_create_layout',
    description: 'Create native editable Figma layers in one ordered batch: pages, sections, auto-layout frames, text, shapes, vectors, groups, booleans, components, variant sets, instances and slices. Use destination page unless the user asks to add inside the referenced container. parentIndex references an earlier container, componentIndex an earlier component or variant set outside the instance subtree. COMPONENT_SET children are COMPONENT layers named e.g. State=Default. Read the returned node IDs. Use this for creating content, not for altering existing layers.',
    parameters,
  },
};
const fail = message => Object.assign(new Error(message), {status: 409});
const idPattern = /^\d+:\d+$/;
const hexPattern = /^#[\da-f]{6}(?:[\da-f]{2})?$/i;

function validate(value, schema, path) {
  let valid = false;
  switch (schema.type) {
    case 'object':
      valid = Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
        schema.required.every(key => Object.hasOwn(value, key)) &&
        Object.keys(value).every(key => Object.hasOwn(schema.properties, key)));
      if (valid) for (const [key, entry] of Object.entries(value)) validate(entry, schema.properties[key], path + '.' + key);
      break;
    case 'array':
      valid = Array.isArray(value) && value.length >= (schema.minItems ?? 0) && value.length <= schema.maxItems;
      if (valid) value.forEach((entry, index) => validate(entry, schema.items, path + ' ' + (index + 1)));
      break;
    case 'number':
    case 'integer':
      valid = Number.isFinite(value) && (schema.type !== 'integer' || Number.isInteger(value)) &&
        value >= schema.minimum && value <= schema.maximum;
      break;
    case 'boolean':
      valid = typeof value === 'boolean';
      break;
    case 'string':
      valid = typeof value === 'string' && (schema.enum ? schema.enum.includes(value) :
        value.length >= schema.minLength && value.length <= schema.maxLength);
      break;
  }
  if (!valid) throw fail('Figma 新建参数有误：' + path);
}

function solid(hex) {
  const channels = hex.slice(1).match(/../g).map(channel => parseInt(channel, 16) / 255);
  return {type: 'SOLID', color: {r: channels[0], g: channels[1], b: channels[2]}, opacity: channels[3] ?? 1};
}

function vectorPath(input) {
  const commands = input?.trim().split(/(?=[MLQCZ])/);
  if (!commands?.[0].startsWith('M')) throw fail('矢量路径需要以绝对坐标 M 开始');
  const lengths = {M: 2, L: 2, Q: 4, C: 6, Z: 0};
  return commands.map(command => {
    const kind = command[0];
    const rest = command.slice(1).trim();
    const values = rest ? rest.split(/[\s,]+/) : [];
    if (values.length !== lengths[kind] || values.some(value =>
      !/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) || Math.abs(Number(value)) > 100000)) {
      throw fail('矢量路径只接受明确的 M、L、Q、C、Z 命令和绝对坐标');
    }
    return [kind, ...values].join(' ');
  }).join(' ');
}

function toPlan(args, target) {
  validate(args, parameters, '设计图层');
  const parentId = args.destination === 'page' ? target.pageId : target.node.id;
  const parentType = args.destination === 'page' ? 'PAGE' : target.node.type;
  if (!idPattern.test(parentId || '') || (args.destination === 'selection' && !figmaLayoutContainers.has(parentType))) {
    throw fail('请选择已验证的 Figma 页面，或选中可添加子图层的容器');
  }
  const childIndexes = args.nodes.map(() => []);
  const levels = [];
  const nodes = args.nodes.map((node, index) => {
    const {type, parentIndex, name, x, y, width, height, rotation, opacity, fill, stroke, strokeWidth, cornerRadius, clipsContent,
      text, fontSize, fontFamily, fontStyle, layout, gap, padding, horizontalSizing, verticalSizing, align,
      pointCount, path, componentIndex, componentKey, variantProperties, booleanOperation} = node;
    const parent = parentIndex === undefined ? undefined : args.nodes[parentIndex];
    const hasChildSizing = horizontalSizing === 'FILL' || verticalSizing === 'FILL';
    if (!name.trim() || (parentIndex !== undefined && (parentIndex >= index || !childContainers.has(parent?.type))) ||
      (type === 'PAGE' && (parentIndex !== undefined || args.destination !== 'page')) ||
      (parent?.type === 'COMPONENT_SET' && (type !== 'COMPONENT' || !/^[^=,]+=[^=,]+(?:,\s*[^=,]+=[^=,]+)*$/.test(name))) ||
      (type === 'SECTION' && args.destination === 'selection' && parentIndex === undefined && parentType !== 'SECTION') ||
      (type === 'SECTION' && parent && !['PAGE', 'SECTION'].includes(parent.type))) {
      throw fail('图层名称或容器层级无效：' + name);
    }
    levels[index] = parent ? levels[parentIndex] + 1 : 1;
    if (levels[index] > 10) throw fail('新建图层最多支持 10 级嵌套');
    if (parent) childIndexes[parentIndex].push(index);
    if (type === 'PAGE' && Object.keys(node).some(key => !['type', 'name'].includes(key))) throw fail('页面只需要名称');
    if (type === 'TEXT' ? text === undefined : [text, fontSize, fontFamily, fontStyle].some(value => value !== undefined)) {
      throw fail('文字内容和排版属性仅适用于 TEXT：' + name);
    }
    if (clipsContent !== undefined && type !== 'FRAME') throw fail('只有画框可裁剪内部内容：' + name);
    if ((fill !== undefined && (!paintTypes.has(type) || (fill !== 'none' && !hexPattern.test(fill)))) ||
      (stroke !== undefined && (!paintTypes.has(type) || !hexPattern.test(stroke))) ||
      (strokeWidth !== undefined && stroke === undefined) ||
      (cornerRadius !== undefined && !roundedTypes.has(type))) throw fail('图层的填充、描边或圆角无效：' + name);
    if ((layout !== undefined && !layoutContainers.has(type)) ||
      ([gap, padding, align].some(value => value !== undefined) && layout === undefined) ||
      ([horizontalSizing, verticalSizing].includes('HUG') && layout === undefined && type !== 'TEXT') ||
      (hasChildSizing && parent?.layout === undefined && (parent || args.destination === 'page'))) {
      throw fail('自动布局属性和容器不匹配：' + name);
    }
    if ((type === 'VECTOR' ? path === undefined : path !== undefined) ||
      (pointCount !== undefined && !['REGULAR_POLYGON', 'STAR'].includes(type)) ||
      (booleanOperation !== undefined && type !== 'BOOLEAN_OPERATION')) throw fail('路径、顶点或布尔参数不适用于图层：' + name);
    if (type === 'INSTANCE') {
      const component = args.nodes[componentIndex];
      let ancestor = parentIndex;
      while (ancestor !== undefined) {
        if (ancestor === componentIndex) throw fail('实例不能引用自己的祖先组件');
        ancestor = args.nodes[ancestor].parentIndex;
      }
      if ((componentIndex === undefined) === (componentKey === undefined) ||
        (componentKey && !/^[\da-z]+$/i.test(componentKey)) ||
        (componentIndex !== undefined && (componentIndex >= index || !['COMPONENT', 'COMPONENT_SET'].includes(component?.type))) ||
        (variantProperties?.length !== new Set(variantProperties?.map(property => property.name)).size && variantProperties !== undefined)) {
        throw fail('实例需要引用此前已定义的组件或 Figma 库组件的 key');
      }
    } else if ([componentIndex, componentKey, variantProperties].some(value => value !== undefined)) {
      throw fail('组件引用和变体属性仅适用于 INSTANCE');
    }
    if ((type === 'LINE' && height !== undefined) || (type === 'TEXT' && height !== undefined && width === undefined) ||
      (['GROUP', 'COMPONENT_SET', 'BOOLEAN_OPERATION'].includes(type) && [width, height].some(value => value !== undefined))) {
      throw fail('此图层的尺寸须由其内容决定，或同时指定文字的宽和高：' + name);
    }
    const options = {name};
    Object.assign(options, Object.fromEntries(Object.entries({x, y, width, height, rotation, opacity, cornerRadius, pointCount})
      .filter(([, value]) => value !== undefined)));
    if (['FRAME', 'COMPONENT'].includes(type) && fill === undefined) options.fills = [];
    if (fill !== undefined) options.fills = fill === 'none' ? [] : [solid(fill)];
    if (stroke !== undefined) Object.assign(options, {strokes: [solid(stroke)], strokeWeight: strokeWidth ?? 1});
    if (text !== undefined) Object.assign(options, {
      characters: text, fontName: {family: fontFamily ?? 'Inter', style: fontStyle ?? 'Regular'},
      fontSize: fontSize ?? 16, textAutoResize: height !== undefined ? 'NONE' : width === undefined ? 'WIDTH_AND_HEIGHT' : 'HEIGHT',
    });
    if (layout) Object.assign(options, {
      layoutMode: layout.toUpperCase(), itemSpacing: gap ?? 8,
      paddingTop: padding ?? 0, paddingRight: padding ?? 0, paddingBottom: padding ?? 0, paddingLeft: padding ?? 0,
      primaryAxisSizingMode: 'FIXED', counterAxisSizingMode: 'FIXED', counterAxisAlignItems: align ?? 'MIN',
    });
    if (horizontalSizing) options.layoutSizingHorizontal = horizontalSizing;
    if (verticalSizing) options.layoutSizingVertical = verticalSizing;
    if (path) options.vectorPaths = [{windingRule: 'NONZERO', data: vectorPath(path)}];
    if (type === 'LINE' && width !== undefined) options.height = 0;
    if (variantProperties) options.props = Object.fromEntries(variantProperties.map(prop => [prop.name, prop.value]));
    return {type, method: type === 'BOOLEAN_OPERATION' ? (booleanOperation ?? 'UNION').toLowerCase() : methods[type], options, parentIndex, componentIndex, componentKey, clipsContent};
  });
  for (const [index, children] of childIndexes.entries()) {
    const {type, options} = nodes[index];
    if ((type === 'GROUP' && children.length === 0) ||
      (['COMPONENT_SET', 'BOOLEAN_OPERATION'].includes(type) && children.length < 2)) {
      throw fail('组、变体集或布尔运算需要子图层：' + options.name);
    }
  }
  const visited = new Set();
  const visiting = new Set();
  function checkDependencies(index) {
    if (visited.has(index)) return;
    if (visiting.has(index)) throw fail('组件引用包含循环依赖');
    visiting.add(index);
    childIndexes[index].forEach(checkDependencies);
    const definition = nodes[index].componentIndex;
    if (definition !== undefined) checkDependencies(definition);
    visiting.delete(index);
    visited.add(index);
  }
  nodes.forEach((_, index) => checkDependencies(index));
  return {parentId, parentType, pageId:target.pageId, nodes, childIndexes};
}

function layoutProgram(input) {
  return `
const input = ${JSON.stringify(input)};
const destination = await figma.getNodeByIdAsync(input.parentId);
if (!destination || destination.id !== input.parentId || destination.type !== input.parentType || destination.locked) throw Error('目标页面或容器已变化');
let page = destination;
while (page && page.type !== 'PAGE') {
  if (page.locked) throw Error('目标容器已锁定');
  page = page.parent;
}
if (!page || input.pageId && page.id !== input.pageId) throw Error('无法验证目标页面');
await figma.setCurrentPageAsync(page);
const plans = [];
function build(index) {
  if (plans[index]) return plans[index];
  const entry = input.nodes[index];
  const children = input.childIndexes[index].map(build);
  const plan = entry.type === 'INSTANCE'
    ? $fig.instance(entry.componentKey ?? build(entry.componentIndex), entry.options)
    : children.length
      ? $fig[entry.method](entry.options, children)
      : $fig[entry.method](entry.options);
  plans[index] = plan;
  return plan;
}
const roots = input.nodes.map((entry, index) => entry.parentIndex === undefined ? index : -1).filter(index => index >= 0);
const rootPlans = roots.map(build);
let nextX = destination.type === 'PAGE'
  ? destination.children.reduce((right, child) => {
      const bounds = child.absoluteBoundingBox;
      return bounds ? Math.max(right, bounds.x + bounds.width + 80) : right;
    }, 0)
  : 0;
const destinationPlan = $fig.get(destination.id);
roots.forEach((index, rootIndex) => {
  const entry = input.nodes[index];
  if (entry.type === 'PAGE') return;
  const root = rootPlans[rootIndex];
  destinationPlan.append(root);
  if (destination.type === 'PAGE' && entry.options.x === undefined) {
    root.set({x: nextX, y: entry.options.y ?? 0});
    nextX += (entry.options.width ?? 600) + 80;
  }
});
await $fig.done();
for (const [index, entry] of input.nodes.entries()) {
  if (entry.clipsContent !== undefined) plans[index].node.clipsContent = entry.clipsContent;
  if (entry.type !== 'COMPONENT_SET') continue;
  const set = plans[index].node;
  const children = set.children;
  const width = Math.max(...children.map(node => node.width));
  const height = Math.max(...children.map(node => node.height));
  const cols = Math.min(3, children.length);
  children.forEach((node, childIndex) => {
    node.x = 24 + (childIndex % cols) * (width + 24);
    node.y = 24 + Math.floor(childIndex / cols) * (height + 24);
  });
  set.resize(24 + cols * (width + 24), 24 + Math.ceil(children.length / cols) * (height + 24));
}
return {rootParentId:destination.id,nodes: plans.map((plan, index) => {
  const node = plan.node;
  if (!node) throw Error('Figma 未返回所有新图层');
  return {id:node.id,type:node.type,name:node.name,parentId:node.parent?.id,width:node.width,height:node.height,
    ...(input.nodes[index].clipsContent !== undefined && {clipsContent:node.clipsContent})};
})};
`;
}

export function prepareFigmaLayout(args, target) {
  const plan = toPlan(args, target);
  const existingIds = new Set([plan.parentId, plan.pageId, target.node?.id]);
  const counts = Object.entries(plan.nodes.reduce((total, {type}) => {
    total[type] = (total[type] ?? 0) + 1;
    return total;
  }, {})).map(([type, count]) => type + ' × ' + count).join('、');
  return {
    summary: ['新建 ' + plan.nodes.length + ' 个可编辑图层（' + counts + '）',
      ...plan.nodes.filter(node => node.parentIndex === undefined).slice(0, 6).map(node => node.options.name)],
    code: layoutProgram(plan),
    verify(result) {
      const nodes = result?.nodes;
      if (result?.rootParentId !== plan.parentId || !Array.isArray(nodes) || nodes.length !== plan.nodes.length ||
        new Set(nodes.map(node => node?.id)).size !== nodes.length || !nodes.every((node, index) => {
          const planned = plan.nodes[index];
          const parentId = planned.parentIndex === undefined ? plan.parentId : nodes[planned.parentIndex]?.id;
          return idPattern.test(node?.id || '') && !existingIds.has(node.id) && node.type === planned.type && node.name === planned.options.name &&
            (planned.clipsContent === undefined || node.clipsContent === planned.clipsContent) &&
            (planned.clipsContent !== true || ['width','height'].every(field=>
              planned.options[field]===undefined||Math.abs(node[field]-planned.options[field])<=0.02)) &&
            (node.type === 'PAGE' ? typeof node.parentId === 'string' : node.parentId === parentId);
        })) throw fail('Figma 未确认完整布局已创建，请先核对原稿');
      return {nodes};
    },
  };
}
