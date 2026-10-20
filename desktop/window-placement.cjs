function childBounds(parent,workArea,{width,height,minWidth,minHeight}){
  width=Math.min(width,workArea.width);height=Math.min(height,workArea.height);
  return {x:Math.max(workArea.x,Math.min(workArea.x+workArea.width-width,Math.round(parent.x+(parent.width-width)/2))),y:Math.max(workArea.y,Math.min(workArea.y+workArea.height-height,Math.round(parent.y+(parent.height-height)/2))),width,height,minWidth:Math.min(minWidth,width),minHeight:Math.min(minHeight,height),resizable:true,movable:true};
}
module.exports={childBounds};
