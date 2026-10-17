import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const desktop=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');

function replaceOnce(text,needle,replacement){
  if(text.split(needle).length!==2)throw Error('NSIS template changed; review installer integration: '+needle);
  return text.replace(needle,()=>replacement);
}

// Generate from the pinned builder's templates instead of maintaining a complete
// fork or editing node_modules. Refuse unexpected template layouts on upgrades.
export function prepareInstallerInclude(appDirectory=path.join(desktop,'dist','win-unpacked'),outputDirectory=path.join(desktop,'dist','.installer')){
  const library=path.join(desktop,'node_modules','app-builder-lib');
  const metadata=JSON.parse(fs.readFileSync(path.join(library,'package.json')));
  if(metadata.version!=='26.15.3')throw Error('Review NSIS integration before upgrading electron-builder.');
  const templates=path.join(library,'templates','nsis');
  const read=file=>fs.readFileSync(path.join(templates,file),'utf8');
  const utility=replaceOnce(read('include/installer.nsh'),'File /r "${APP_BUILD_DIR}\\*.*"',
    'File /r "${APP_BUILD_DIR}\\*.*"\n    DetailPrint "$(perfumerPublishing)"\n    !insertmacro copyFile "$EXEPATH" "$LOCALAPPDATA\\${APP_INSTALLER_STORE_FILE}"');
  let section=replaceOnce(read('installSection.nsh'),'!include installer.nsh',utility);
  section=replaceOnce(section,'SetDetailsPrint none','SetDetailsPrint both');
  section=replaceOnce(section,'!insertmacro installApplicationFiles',
    'DetailPrint "$(perfumerPreparing)"\n!insertmacro installApplicationFiles');
  // Use the builder template's existing native-file branch. NSIS zlib decoding
  // gives Unicode filenames, normal byte progress and native write/retry errors,
  // without the Nsis7z temporary-tree copy or nsisunz's Unicode-name limitation.
  const escape=value=>path.resolve(value).replaceAll('$','$$').replaceAll('"','$\\"');
  // Keep builder's standard installer.nsi and its separate uninstaller build.
  // A custom nsis.script bypasses that build, leaving UNINSTALLER_OUT_FILE empty.
  // Only override the install section; the upstream uninstall pages, functions,
  // upgrade handling and signing path remain intact.
  fs.mkdirSync(outputDirectory,{recursive:true});
  // Keep unchanged sibling templates beside the override: NSIS's built-in
  // MultiUser.nsh otherwise wins before a later include-directory entry.
  for(const name of fs.readdirSync(templates))if(name.endsWith('.nsh')&&name!=='installSection.nsh'){
    fs.copyFileSync(path.join(templates,name),path.join(outputDirectory,name));
  }
  fs.writeFileSync(path.join(outputDirectory,'installSection.nsh'),'!define PERFUMER_NATIVE_SECTION_SELECTED\n'+section);
  // NSIS 3.0.4 has no /prepend and searches its cwd before include directories.
  // Move only the compiler cwd; every real input/output path is absolute.
  const script=`!addincludedir "${escape(templates)}"\n!cd "${escape(outputDirectory)}"\n!define APP_BUILD_DIR "${escape(appDirectory)}"\nSetCompressor /FINAL zlib\nSetCompress auto\n!include "${escape(path.join(desktop,'build','installer-ui.nsh'))}"\n`+
    '!macro customInstall\n  !ifndef PERFUMER_NATIVE_SECTION_SELECTED\n    !error "The native Perfumer install section was not selected."\n  !endif\n!macroend\n';
  const output=path.join(outputDirectory,'installer-include.nsh');
  fs.writeFileSync(output,script);
  return output;
}
