export function settings(value) {
  const limits={floor:[-90,-10],target:[-54,-3],ceiling:[-24,-0.1]};
  for(const [name,[min,max]] of Object.entries(limits)) if(!Number.isFinite(value[name]) || value[name]<min || value[name]>max)
    throw new Error('校准参数超出支持范围。');
  return {...value};
}
