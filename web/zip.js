/* A dependency-free UTF-8 ZIP for source projects with known file names. */
function cradleZip(members){
  const crcTable=Uint32Array.from({length:256},(_,byte)=>{
    let crc=byte;
    for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);
    return crc
  });
  function crc32(data){
    let crc=0xffffffff;
    for(const byte of data)crc=(crc>>>8)^crcTable[(crc^byte)&255];
    return (crc^0xffffffff)>>>0
  }
  const encode=new TextEncoder();
  const entries=members.map(([path,text])=>{
      const data=encode.encode(text);
      return {name:encode.encode(path),data,crc:crc32(data)}
    });
    const size=entries.reduce((total,e)=>total+30+46+2*e.name.length+e.data.length,22);
    if(size>0xffffffff)throw new RangeError('Project too large for a portable ZIP.');
    const bytes=new Uint8Array(size),view=new DataView(bytes.buffer);
    let at=0;
    const u16=n=>{view.setUint16(at,n,true);at+=2};
    const u32=n=>{view.setUint32(at,n,true);at+=4};
    const put=data=>{bytes.set(data,at);at+=data.length};
    function fields(entry){
      u16(20);u16(0x0800);u16(0);             // ZIP 2.0, UTF-8, stored
      u16(0);u16(0x0021);                     // 1980-01-01
      u32(entry.crc);u32(entry.data.length);u32(entry.data.length);
      u16(entry.name.length);u16(0)
    }
    for(const entry of entries){
      entry.offset=at;
      u32(0x04034b50);fields(entry);put(entry.name);put(entry.data)
    }
    const directory=at;
    for(const entry of entries){
      u32(0x02014b50);u16(0x0314);fields(entry);
      u16(0);u16(0);u16(0);u32(0o100644<<16);u32(entry.offset);put(entry.name)
    }
    const length=at-directory;
    u32(0x06054b50);u16(0);u16(0);u16(entries.length);u16(entries.length);
    u32(length);u32(directory);u16(0);
  return bytes
}
