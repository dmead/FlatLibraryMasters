/*
 * FlatLibraryMasters.js  —  PJSR wrapper for batch master-flat generation
 *
 * For each date folder under each CONFIG.flatsRoots entrys:
 *   <flatsRoot>/<YYYY-MM-DD>/FLAT/*.fits      (raw flats, one session)
 * this script:
 *   1. SCAN    - inventories sessions, filters, and frame counts (header/filename based)
 *   2. RUN     - spawns a fresh PixInsight instance running WBPP in automation
 *                mode with -d=<FLAT dir> (+ bias dir) and -o=<date>/MASTERS
 *   3. VERIFY  - checks every expected master exists, opens, and has a sane median
 *   4. CLEANUP - quarantines (or deletes) the raw flats of verified sessions
 *
 * SAFETY DEFAULTS: dryRun = true, cleanup = quarantine (move, not delete).
 * Nothing is removed until you flip both switches deliberately.
 *
 * Run from: Script Editor inside your normal PixInsight instance.
 */

#include <pjsr/DataType.jsh>

// ------------------------------------------------------------------ CONFIG --
var CONFIG = {
   flatsRoots       : [ "Y:/flats-triplet" ],             // <-- library roots
   biasDir          : "D:/telescope_data/biases/qhy533m",         // <-- master bias directory
   pixInsightExe    : "C:/Program Files/PixInsight/bin/PixInsight.exe",
   wbppScript       : "C:/Program Files/PixInsight/src/scripts/BatchPreProcessing/WBPP.js",

   // WBPP automation arguments, per session (parameter names confirmed via Alt+A
   // automation help for this WBPP version). Placeholders:
   //   {WBPP} script path   {FLAT} raw flat dir   {BIAS} bias dir   {OUT} MASTERS dir
   wbppArgTemplate  : [ "-n",
                        "--automation-mode",
                        "-r={WBPP},automationMode=true,dir={FLAT},{BIASFILES},outputDirectory={OUT},generateRejectionMaps=false",
                        "--force-exit" ],

   // header keywords used for bias selection (adjust if your capture software differs)
   gainKeyword      : "GAIN",
   offsetKeyword    : "OFFSET",

   // fallback gain/offset for masters whose headers lack the keywords
   // (matched by substring of the path relative to biasDir; header values win when present)
   biasOverrides    : [
      { pathContains: "2024-09-06-gain-0-offset-30", gain: 0, offset: 30 },
      { pathContains: "bias-0g",                     gain: 0, offset: 30 },
      { pathContains: "04-07-2026",                  gain: 0, offset: 30 }  // TODO: confirm settings!
   ],

   removeIntermediates : true,   // delete WBPP's calibrated/ subtree after verified cleanup

   mastersDirName   : "MASTERS",
   rawDirName       : "FLAT",

   // directory names (case-insensitive) that hold raw subs in older layouts;
   // normalize flattens their contents into the raw dir
   nestedRawDirNames : [ "subframes", "flatwizard" ],

   // optional scratch directory for WBPP output (set to a path on a disk with
   // plenty of free space, e.g. "C:/wbpp_scratch"; masters are moved back to
   // each session's MASTERS dir afterward). "" = write directly to MASTERS.
   workDir          : "z:/wbpp-scratch",

   // which phases to execute
   mode             : "full",     // "scan" | "run" | "verify" | "cleanup" | "full" | "wbpp-args" | "keywords"

   // session selection: [] = all date folders; or e.g. ["2026-04-27","2026-05-03"]
   onlySessions     : [],
   skipIfMastersExist : true,     // don't re-run sessions that already have a MASTERS dir

   // when true, sessions that still have raw subs get their existing masters
   // moved aside (to <date>/MASTERS_SUPERSEDED) and are re-run through the
   // pipeline, replacing legacy/manual masters with freshly audited ones
   supersedeExistingMasters : true,

   // verification thresholds (normalized [0,1] median of the master flat)
   medianMin        : 0.15,
   medianMax        : 0.85,

   // delete masters that fail to open after a retry (hard corruption only;
   // median-range failures are never deleted). Honors dryRun.
   deleteCorruptMasters : true,

   // cleanup behaviour
   dryRun           : true,       // true = report only, touch nothing
   quarantine       : true,       // true = move raws to FLAT_QUARANTINE; false = DELETE
   quarantineDirName: "FLAT_QUARANTINE",

   fitsExtensions   : [ ".fits", ".fit", ".fts", ".xisf" ]
};
// -----------------------------------------------------------------------------

function isDateFolder( name )
{
   return /^\d{4}-\d{2}-\d{2}$/.test( name );
}

function hasFitsExtension( name )
{
   let n = name.toLowerCase();
   for ( let i = 0; i < CONFIG.fitsExtensions.length; ++i )
      if ( n.endsWith( CONFIG.fitsExtensions[i] ) )
         return true;
   return false;
}

function listDir( dir, wantDirs )
{
   let out = [];
   let f = new FileFind;
   if ( f.begin( dir + "/*" ) )
      do
      {
         if ( f.name == "." || f.name == ".." )
            continue;
         if ( wantDirs && f.isDirectory )
            out.push( f.name );
         else if ( !wantDirs && f.isFile )
            out.push( f.name );
      }
      while ( f.next() );
   return out;
}

// filter token from names like 2026-04-28_05-13-47_lum_10.20_3.20s_0001.fits
function filterFromFileName( name )
{
   let parts = File.extractName( name ).split( "_" );
   return ( parts.length >= 3 ) ? parts[2].toLowerCase() : "UNKNOWN";
}

// move with fallback: some PJSR builds lack a native move
function safeMoveFile( src, dst )
{
   try
   {
      if ( typeof File.move == "function" )
      {
         File.move( src, dst );
         return;
      }
   }
   catch ( e ) { /* fall through to copy+remove */ }
   File.copyFile( dst, src );   // NB: PJSR order is (target, source)
   File.remove( src );
}

// find an existing child dir matching configuredName, ignoring case and an
// optional trailing "s" (FLAT/Flats/flat, MASTERS/master...); returns the
// actual on-disk name, or configuredName if none exists yet
function resolveChildDir( parentDir, configuredName )
{
   let want = configuredName.toLowerCase().replace( /s$/, "" );
   let subdirs = listDir( parentDir, true );
   for ( let d = 0; d < subdirs.length; ++d )
      if ( subdirs[d].toLowerCase().replace( /s$/, "" ) == want )
         return subdirs[d];
   return configuredName;
}

// ------------------------------------------------------------------ SCAN ----
// includeMastersOnly: also return sessions that have masters but no raws
// (quarantine-cleared / manually processed), so verify can audit them
function scanLibrary( includeMastersOnly )
{
   let sessions = [];
   let multiRoot = CONFIG.flatsRoots.length > 1;
   function pushMastersOnly( root, date, dateDir )
   {
      let mastersName = resolveChildDir( dateDir, CONFIG.mastersDirName );
      let mDir = dateDir + "/" + mastersName;
      if ( findMasterFlats( mDir ).length == 0 )
         return;
      sessions.push( {
         date       : date,
         name       : ( multiRoot ? ( date + " [" + root + "]" ) : date ) + " (masters only)",
         dateDir    : dateDir,
         rawDir     : dateDir + "/" + CONFIG.rawDirName,
         mastersDir : mDir,
         files      : [],
         filters    : {}
      } );
   }
   for ( let r = 0; r < CONFIG.flatsRoots.length; ++r )
   {
      let root = CONFIG.flatsRoots[r];
      if ( !File.directoryExists( root ) )
      {
         console.warningln( "flats root not found (skipped): " + root );
         continue;
      }
      let dates = listDir( root, true ).filter( isDateFolder ).sort();
      for ( let i = 0; i < dates.length; ++i )
      {
         if ( CONFIG.onlySessions.length > 0 && CONFIG.onlySessions.indexOf( dates[i] ) < 0 )
            continue;

         let dateDir = root + "/" + dates[i];
         let rawName = resolveChildDir( dateDir, CONFIG.rawDirName );
         let rawDir  = dateDir + "/" + rawName;
         if ( !File.directoryExists( rawDir ) )
         {
            let loose = listDir( dateDir, false ).filter( hasFitsExtension );
            let hasNested = listDir( dateDir, true )
                               .some( n => CONFIG.nestedRawDirNames.indexOf( n.toLowerCase() ) >= 0 );
            if ( loose.length > 0 || hasNested )
               console.warningln( dates[i] + " : " +
                  ( loose.length > 0 ? loose.length + " loose FITS file(s)" : "" ) +
                  ( loose.length > 0 && hasNested ? " and " : "" ) +
                  ( hasNested ? "a nested raw directory (" + CONFIG.nestedRawDirNames.join( "/" ) + ")" : "" ) +
                  " in " + dateDir + " - run mode:\"normalize\" to restructure" );
            else if ( includeMastersOnly )
               pushMastersOnly( root, dates[i], dateDir );
            continue;
         }

         let files = listDir( rawDir, false ).filter( hasFitsExtension );
         if ( files.length == 0 )
         {
            let nested = [];
            for ( let e = 0; e < CONFIG.fitsExtensions.length; ++e )
               nested = nested.concat(
                  searchDirectory( rawDir + "/*" + CONFIG.fitsExtensions[e], true ) );
            if ( nested.length > 0 )
            {
               console.warningln( dates[i] + " : " + nested.length + " file(s) nested in subdirectories of " +
                                  rawDir + " - run mode:\"normalize\" to flatten" );
               continue;
            }
            let sibNested = listDir( dateDir, true )
                               .some( n => CONFIG.nestedRawDirNames.indexOf( n.toLowerCase() ) >= 0 );
            if ( sibNested )
            {
               console.warningln( dates[i] + " : " + rawDir + " is empty but a nested raw directory (" +
                                  CONFIG.nestedRawDirNames.join( "/" ) + ") exists in " + dateDir +
                                  " - run mode:\"normalize\" to restructure" );
               continue;
            }
            let q = dateDir + "/" + CONFIG.quarantineDirName;
            console.warningln( dates[i] + " : " + rawDir + " exists but is EMPTY" +
               ( File.directoryExists( q )
                   ? " (raws are in " + CONFIG.quarantineDirName + " - already processed)"
                   : " (no quarantine dir found - where did the raws go?)" ) );
            if ( includeMastersOnly )
               pushMastersOnly( root, dates[i], dateDir );
            continue;
         }

         // use an existing masters dir regardless of case and optional trailing "s"
         let mastersName = resolveChildDir( dateDir, CONFIG.mastersDirName );

         let filters = {};
         for ( let k = 0; k < files.length; ++k )
         {
            let flt = filterFromFileName( files[k] );
            filters[flt] = ( filters.hasOwnProperty( flt ) ? filters[flt] : 0 ) + 1;
         }

         sessions.push( {
            date       : dates[i],
            name       : multiRoot ? ( dates[i] + " [" + root + "]" ) : dates[i],
            dateDir    : dateDir,
            rawDir     : rawDir,
            mastersDir : dateDir + "/" + mastersName,
            files      : files,
            filters    : filters
         } );
      }
   }
   return sessions;
}

function reportScan( sessions )
{
   console.writeln( "" );
   console.writeln( "== SCAN: " + sessions.length + " session(s) under " + CONFIG.flatsRoots.join( ", " ) + " ==" );
   for ( let i = 0; i < sessions.length; ++i )
   {
      let s = sessions[i];
      let parts = [];
      for ( let flt in s.filters )
         parts.push( flt + " x" + s.filters[flt] );
      let nm = findMasterFlats( s.mastersDir ).length;
      let m = ( nm > 0 ) ? ( "  [" + nm + " masters]" )
                         : ( File.directoryExists( s.mastersDir ) ? "  [MASTERS empty!]" : "" );
      console.writeln( s.name + " : " + s.files.length + " frames  (" + parts.join( ", " ) + ")" + m );
   }
}

// master flat files under a MASTERS dir (recursive; WBPP nests output dirs)
function findMasterFlats( mastersDir )
{
   if ( !File.directoryExists( mastersDir ) )
      return [];
   return searchDirectory( mastersDir + "/*master*lat*", true ).filter( hasFitsExtension );
}

// ------------------------------------------------------------ BIAS SELECT ---
// read FITS keywords (headers only, no pixel data) into a name->value map
function readHeaderKeywords( path )
{
   try
   {
      let ff = new FileFormat( File.extractExtension( path ), true/*read*/, false/*write*/ );
      let inst = new FileFormatInstance( ff );
      if ( inst.open( path, "verbosity 0" ).length == 0 )
         return null;
      let map = {};
      let kw = inst.keywords;
      for ( let i = 0; i < kw.length; ++i )
         map[kw[i].name.toUpperCase()] = kw[i].value.toString().replace( /^'+|'+$/g, "" ).trim();
      inst.close();
      return map;
   }
   catch ( e )
   {
      return null;
   }
}

function keywordNumber( map, name )
{
   return ( map != null && map.hasOwnProperty( name ) ) ? parseFloat( map[name] ) : NaN;
}

// date (ms epoch) from a keyword map's DATE-OBS/DATE, or NaN
function keywordTime( map )
{
   let names = [ "DATE-OBS", "DATE-END", "DATE" ];
   for ( let i = 0; i < names.length; ++i )
      if ( map != null && map.hasOwnProperty( names[i] ) )
      {
         let m = map[names[i]].match( /(\d{4})-(\d{2})-(\d{2})/ );
         if ( m )
            return new Date( parseInt( m[1] ), parseInt( m[2] ) - 1, parseInt( m[3] ) ).getTime();
      }
   return NaN;
}

// sensor temperature: CCD-TEMP keyword, falling back to the 4th filename token
function sensorTemp( map, fileName )
{
   let t = keywordNumber( map, "CCD-TEMP" );
   if ( !isNaN( t ) )
      return t;
   if ( fileName != undefined )
   {
      let parts = File.extractName( fileName ).split( "_" );
      if ( parts.length >= 4 )
      {
         let v = parseFloat( parts[3] );
         if ( !isNaN( v ) )
            return v;
      }
   }
   return NaN;
}

var g_biasIndex = null;

// scan biasDir RECURSIVELY once: [{path, rel, gain, offset, time}]
function buildBiasIndex()
{
   if ( g_biasIndex != null )
      return g_biasIndex;
   g_biasIndex = [];
   let files = [];
   for ( let e = 0; e < CONFIG.fitsExtensions.length; ++e )
      files = files.concat( searchDirectory( CONFIG.biasDir + "/*" + CONFIG.fitsExtensions[e], true ) );
   let all = files.length;
   files = files.filter( p => File.extractName( p ).toLowerCase().indexOf( "master" ) >= 0 );
   console.writeln( "indexing " + files.length + " master-named bias file(s) under " + CONFIG.biasDir +
                    "  (" + ( all - files.length ) + " non-master files ignored)" );
   for ( let i = 0; i < files.length; ++i )
   {
      let p = files[i];
      let rel = p.substring( CONFIG.biasDir.length + 1 );
      let k = readHeaderKeywords( p );
      let b = { path   : p,
                rel    : rel,
                gain   : keywordNumber( k, CONFIG.gainKeyword ),
                offset : keywordNumber( k, CONFIG.offsetKeyword ),
                time   : keywordTime( k ) };
      // fallback: configured overrides for masters lacking header keywords
      if ( isNaN( b.gain ) || isNaN( b.offset ) )
         for ( let o = 0; o < CONFIG.biasOverrides.length; ++o )
            if ( rel.indexOf( CONFIG.biasOverrides[o].pathContains ) >= 0 )
            {
               if ( isNaN( b.gain ) )   b.gain   = CONFIG.biasOverrides[o].gain;
               if ( isNaN( b.offset ) ) b.offset = CONFIG.biasOverrides[o].offset;
               console.writeln( "   (override applied: " + CONFIG.biasOverrides[o].pathContains + ")" );
               break;
            }
      if ( isNaN( b.gain ) || isNaN( b.offset ) )
         console.warningln( "   " + rel + " : missing " + CONFIG.gainKeyword + "/" +
                            CONFIG.offsetKeyword + " keywords - excluded from matching" );
      else
      {
         g_biasIndex.push( b );
         let tmp = sensorTemp( k, rel );
         console.writeln( format( "   GAIN=%g OFFSET=%g %s %s  ", b.gain, b.offset,
                          isNaN( b.time ) ? "(no date)" : new Date( b.time ).toISOString().substring( 0, 10 ),
                          isNaN( tmp ) ? "(temp n/a)" : format( "%.1fC", tmp ) )
                          + rel );
      }
   }
   return g_biasIndex;
}

// per session: unique gain/offset combos (sampled from one flat per filter),
// then the closest-in-time matching bias master for each combo.
function selectBiasesForSession( s )
{
   let out = { ok: true, files: [], notes: [] };

   let combos = {};
   let seenFilter = {};
   let unreadable = [];
   for ( let i = 0; i < s.files.length; ++i )
   {
      let flt = filterFromFileName( s.files[i] );
      if ( seenFilter.hasOwnProperty( flt ) )
         continue;
      let k = readHeaderKeywords( s.rawDir + "/" + s.files[i] );
      if ( k == null )
      {
         unreadable.push( s.files[i] );
         continue;   // corrupt/unreadable: try the next file of this filter
      }
      let gain = keywordNumber( k, CONFIG.gainKeyword );
      let off  = keywordNumber( k, CONFIG.offsetKeyword );
      if ( isNaN( gain ) || isNaN( off ) )
      {
         out.ok = false;
         out.notes.push( "flat '" + s.files[i] + "' missing gain/offset keywords" );
         seenFilter[flt] = true;
         continue;
      }
      seenFilter[flt] = true;
      let key = gain + "|" + off;
      if ( !combos.hasOwnProperty( key ) )
         combos[key] = { gain: gain, offset: off, filters: [], temp: sensorTemp( k, s.files[i] ) };
      combos[key].filters.push( flt );
   }
   if ( unreadable.length > 0 )
      out.notes.push( unreadable.length + " unreadable file(s) skipped during sampling, e.g. " + unreadable[0] +
                      " - investigate/remove these before a real run (WBPP will also fail on them)" );

   let dm = s.date.match( /(\d{4})-(\d{2})-(\d{2})/ );
   let sessionTime = new Date( parseInt( dm[1] ), parseInt( dm[2] ) - 1, parseInt( dm[3] ) ).getTime();

   let idx = buildBiasIndex();
   for ( let key in combos )
   {
      let c = combos[key];
      let best = null, bestDist = Infinity;
      for ( let i = 0; i < idx.length; ++i )
      {
         let b = idx[i];
         if ( Math.abs( b.gain - c.gain ) > 1e-6 || Math.abs( b.offset - c.offset ) > 1e-6 )
            continue;
         let dist = isNaN( b.time ) ? Infinity : Math.abs( b.time - sessionTime );
         if ( best == null || dist < bestDist )
         {
            best = b;
            bestDist = dist;
         }
      }
      if ( best == null )
      {
         out.ok = false;
         out.notes.push( format( "no master bias for GAIN=%g OFFSET=%g", c.gain, c.offset ) +
                         " (filters: " + c.filters.join( "," ) + ")" );
      }
      else
      {
         if ( out.files.indexOf( best.path ) < 0 )
            out.files.push( best.path );
         out.notes.push( format( "GAIN=%g OFFSET=%g", c.gain, c.offset ) +
                         ( isNaN( c.temp ) ? "" : format( " %.1fC", c.temp ) ) +
                         " (" + c.filters.join( "," ) + ") -> " + best.rel +
                         ( isNaN( best.time ) ? " [no date in header!]"
                                              : format( " [%.0f days apart]", bestDist / 86400000 ) ) );
      }
   }
   return out;
}

// true if every filter in the session has at least one master whose
// filename contains the filter name (same matching as verification)
function mastersCoverFilters( s )
{
   let masters = findMasterFlats( s.mastersDir );
   for ( let flt in s.filters )
   {
      let found = false;
      for ( let i = 0; i < masters.length; ++i )
         if ( masters[i].toLowerCase().indexOf( flt ) >= 0 )
            found = true;
      if ( !found )
         return false;
   }
   return true;
}

// ------------------------------------------------------------------ RUN -----
function runSession( s )
{
   let nFilters = 0;
   for ( let f in s.filters )
      ++nFilters;

   // optionally move existing masters aside so this session regenerates
   if ( CONFIG.supersedeExistingMasters && s.files.length > 0 )
   {
      let existing = findMasterFlats( s.mastersDir );
      if ( existing.length > 0 )
      {
         if ( CONFIG.dryRun )
            console.writeln( s.name + " : DRY RUN - would supersede " + existing.length +
                             " existing master(s) and re-run" );
         else
         {
            let supDir = s.dateDir + "/MASTERS_SUPERSEDED";
            if ( !File.directoryExists( supDir ) )
               File.createDirectory( supDir, true );
            for ( let i = 0; i < existing.length; ++i )
            {
               let dst = supDir + "/" + File.extractName( existing[i] ) + File.extractExtension( existing[i] );
               if ( File.exists( dst ) )
                  dst = supDir + "/" + File.extractName( existing[i] ) + "_" + Date.now() % 100000 +
                        File.extractExtension( existing[i] );
               safeMoveFile( existing[i], dst );
            }
            console.writeln( s.name + " : superseded " + existing.length + " existing master(s) -> " + supDir );
         }
      }
   }

   let nMasters = findMasterFlats( s.mastersDir ).length;
   if ( CONFIG.skipIfMastersExist && nMasters > 0 && mastersCoverFilters( s ) )
   {
      console.writeln( s.name + " : skipped (" + nMasters + " masters, all " + nFilters + " filters covered)" );
      return true;
   }
   if ( nMasters > 0 )
      console.warningln( s.name + " : masters present (" + nMasters + ") but not all " + nFilters +
                         " filters covered - re-running; stale masters will be superseded" );
   else if ( File.directoryExists( s.mastersDir ) )
      console.warningln( s.name + " : MASTERS dir exists but is empty (interrupted run?) - re-running" );

   let sel = selectBiasesForSession( s );
   for ( let i = 0; i < sel.notes.length; ++i )
      console.writeln( s.name + " : bias  " + sel.notes[i] );
   if ( !sel.ok )
   {
      console.criticalln( s.name + " : bias selection FAILED - session skipped" );
      return false;
   }
   let biasTokens = sel.files.map( p => "file=" + p ).join( "," );

   if ( CONFIG.dryRun )
   {
      console.writeln( s.name + " : DRY RUN - would launch WBPP  FLAT=" + s.rawDir + "  OUT=" + s.mastersDir );
      return true;
   }

   // scratch redirection: if workDir is set, WBPP writes there (ideally a
   // different disk with more free space) and masters are moved back afterward
   let usingWorkDir = ( CONFIG.workDir != undefined && CONFIG.workDir != "" );
   let outDir = usingWorkDir ? ( CONFIG.workDir + "/" + s.date ) : s.mastersDir;

   if ( !File.directoryExists( outDir ) )
      File.createDirectory( outDir, true );

   let args = [];
   for ( let i = 0; i < CONFIG.wbppArgTemplate.length; ++i )
      args.push( CONFIG.wbppArgTemplate[i]
                   .replace( "{WBPP}", CONFIG.wbppScript )
                   .replace( /\{FLAT\}/g, s.rawDir )
                   .replace( /\{BIASFILES\}/g, biasTokens )
                   .replace( /\{OUT\}/g,  outDir ) );

   console.writeln( s.name + " : launching WBPP ..." );
   console.writeln( "   " + CONFIG.pixInsightExe + " " + args.join( " " ) );
   console.flush();

   let exitCode = ExternalProcess.execute( CONFIG.pixInsightExe, args ); // blocking
   console.writeln( s.name + " : WBPP instance exited with code " + exitCode );

   // reclaim scratch space IMMEDIATELY, regardless of exit status: calibrated
   // intermediates are ~2x raw size and are always regenerable from the raws.
   if ( CONFIG.removeIntermediates )
   {
      let calDir = outDir + "/calibrated";
      if ( File.directoryExists( calDir ) )
      {
         deleteTree( calDir );
         console.writeln( s.name + " : removed intermediates: " + calDir );
      }
   }

   // if using a scratch workDir, move masters to the session MASTERS dir
   if ( usingWorkDir )
   {
      let made = findMasterFlats( outDir );
      if ( !File.directoryExists( s.mastersDir ) )
         File.createDirectory( s.mastersDir, true );
      for ( let i = 0; i < made.length; ++i )
         safeMoveFile( made[i], s.mastersDir + "/" + File.extractName( made[i] ) + File.extractExtension( made[i] ) );
      console.writeln( s.name + " : moved " + made.length + " master(s) to " + s.mastersDir );
      deleteTree( outDir );
   }
   return exitCode == 0;
}

// ------------------------------------------------------------------ VERIFY --
function verifySession( s )
{
   let result = { date: s.name, ok: true, notes: [] };

   if ( !File.directoryExists( s.mastersDir ) )
   {
      result.ok = false;
      result.notes.push( "no MASTERS directory" );
      return result;
   }

   // recursively collect masterFlat files under MASTERS (WBPP nests output dirs)
   let masters = findMasterFlats( s.mastersDir );

   // every filter seen in the raws must have at least one master
   for ( let flt in s.filters )
   {
      let found = false;
      for ( let i = 0; i < masters.length; ++i )
         if ( masters[i].toLowerCase().indexOf( flt ) >= 0 )
            found = true;
      if ( !found )
      {
         result.ok = false;
         result.notes.push( "no master for filter '" + flt + "'" );
      }
   }

   // open each master, check median sanity
   for ( let i = 0; i < masters.length; ++i )
   {
      let w = null;
      for ( let attempt = 0; attempt < 2 && ( w == null || w.length == 0 ); ++attempt )
      {
         try
         {
            w = ImageWindow.open( masters[i] );
         }
         catch ( e )
         {
            w = null;
         }
      }
      if ( w == null || w.length == 0 )
      {
         result.ok = false;
         if ( CONFIG.deleteCorruptMasters && !CONFIG.dryRun )
         {
            File.remove( masters[i] );
            result.notes.push( "CORRUPT master DELETED (failed to open twice): " + masters[i] );
         }
         else
            result.notes.push( "CORRUPT/unreadable master" +
               ( CONFIG.deleteCorruptMasters ? " - DRY RUN, would delete" : " (delete it and re-run)" ) +
               ": " + masters[i] );
         continue;
      }
      let med = w[0].mainView.image.median();
      for ( let k = 0; k < w.length; ++k )   // multi-image XISF: close ALL windows
         w[k].forceClose();
      if ( med < CONFIG.medianMin || med > CONFIG.medianMax )
      {
         result.ok = false;
         result.notes.push( format( "median %.4f out of range: ", med ) + File.extractName( masters[i] ) );
      }
      else
         result.notes.push( format( "OK  median %.4f  ", med ) + File.extractName( masters[i] ) );
   }

   if ( masters.length == 0 )
   {
      result.ok = false;
      result.notes.push( "no master flats found under " + s.mastersDir );
   }
   return result;
}

// recursive delete of a directory tree (used only on WBPP intermediates)
function deleteTree( dir )
{
   if ( !File.directoryExists( dir ) )
      return;
   let f = new FileFind;
   if ( f.begin( dir + "/*" ) )
      do
      {
         if ( f.name == "." || f.name == ".." )
            continue;
         let p = dir + "/" + f.name;
         if ( f.isDirectory )
            deleteTree( p );
         else
            File.remove( p );
      }
      while ( f.next() );
   File.removeDirectory( dir );
}

// ------------------------------------------------------------------ CLEANUP -
function cleanupSession( s, verified )
{
   if ( !verified.ok )
   {
      console.criticalln( s.name + " : verification FAILED - raws untouched. " + verified.notes.join( "; " ) );
      return;
   }

   if ( CONFIG.dryRun )
   {
      console.writeln( s.name + " : DRY RUN - would " +
         ( CONFIG.quarantine ? "quarantine" : "DELETE" ) + " " + s.files.length + " raw flats" +
         ( CONFIG.removeIntermediates ? " and remove calibrated/ intermediates" : "" ) );
      return;
   }

   if ( CONFIG.quarantine )
   {
      let qDir = s.dateDir + "/" + CONFIG.quarantineDirName;
      if ( !File.directoryExists( qDir ) )
         File.createDirectory( qDir, true );
      for ( let i = 0; i < s.files.length; ++i )
         safeMoveFile( s.rawDir + "/" + s.files[i], qDir + "/" + s.files[i] );
      console.writeln( s.name + " : quarantined " + s.files.length + " raws -> " + qDir );
   }
   else
   {
      for ( let i = 0; i < s.files.length; ++i )
         File.remove( s.rawDir + "/" + s.files[i] );
      console.warningln( s.name + " : DELETED " + s.files.length + " raw flats" );
   }

   if ( CONFIG.removeIntermediates )
   {
      let calDir = s.mastersDir + "/calibrated";
      if ( File.directoryExists( calDir ) )
      {
         deleteTree( calDir );
         console.writeln( s.name + " : removed intermediates: " + calDir );
      }
   }
}

// ------------------------------------------------------------- UTILITIES ----
// Resolve the WBPP script path: use CONFIG value if it exists, otherwise
// search the PixInsight install tree (derived from pixInsightExe).
function resolveWbppPath()
{
   if ( File.exists( CONFIG.wbppScript ) )
      return CONFIG.wbppScript;

   // derive <install root> from pixInsightExe by string ops (File.extractDirectory
   // strips the Windows drive letter, so don't use it here)
   let binDir  = CONFIG.pixInsightExe.substring( 0, CONFIG.pixInsightExe.lastIndexOf( '/' ) );
   let rootDir = binDir.substring( 0, binDir.lastIndexOf( '/' ) );
   console.writeln( "configured wbppScript not found; searching " + rootDir + " ..." );

   let hits = searchDirectory( rootDir + "/*.js", true ).filter(
      p => {
         let n = File.extractName( p );
         return n == "WBPP" || n == "WeightedBatchPreprocessing";
      } );

   if ( hits.length == 0 )
   {
      console.criticalln( "WeightedBatchPreprocessing.js not found under " + rootDir );
      console.criticalln( "Find the real path via SCRIPT > Feature Scripts in PixInsight" );
      console.criticalln( "(select WeightedBatchPreprocessing; the dialog shows its full file path)" );
      console.criticalln( "then set CONFIG.wbppScript to it." );
      return null;
   }
   if ( hits.length > 1 )
      console.warningln( "multiple WBPP copies found; using first:\n   " + hits.join( "\n   " ) );

   console.writeln( "WBPP located: " + hits[0] );
   CONFIG.wbppScript = hits[0];
   return hits[0];
}

// grep WBPP's source for its automation argument handling so you can confirm
// the exact tokens your installed version expects.
function dumpWbppArguments()
{
   if ( resolveWbppPath() == null )
      return;
   let srcDir = File.extractDirectory( CONFIG.wbppScript );
   let sources = searchDirectory( srcDir + "/*.js", true );
   console.writeln( "== argument-related lines in " + srcDir + " (" + sources.length + " files) ==" );
   let total = 0;
   for ( let f = 0; f < sources.length; ++f )
   {
      let lines = File.readLines( sources[f] );
      let name = File.extractName( sources[f] );
      for ( let i = 0; i < lines.length; ++i )
         if ( /jsArguments|automation/i.test( lines[i] ) )
         {
            console.writeln( name + format( ":%5d  ", i + 1 ) + lines[i].trim() );
            ++total;
         }
   }
   if ( total == 0 )
      console.warningln( "no automation/argument handling found anywhere in " + srcDir +
                         " - this WBPP version may not support headless automation args" );
}

function dumpWbppArgumentsLegacy()
{
   let lines = File.readLines( CONFIG.wbppScript );
   console.writeln( "== argument-related lines in " + CONFIG.wbppScript + " ==" );
   for ( let i = 0; i < lines.length; ++i )
      if ( /jsArguments|argument|automation/i.test( lines[i] ) )
         console.writeln( format( "%5d: ", i + 1 ) + lines[i].trim() );
}

// dump ALL keywords from every master-named file in the bias directory,
// to diagnose what gain/offset/date information the masters actually carry.
function dumpBiasKeywords()
{
   let files = [];
   for ( let e = 0; e < CONFIG.fitsExtensions.length; ++e )
      files = files.concat( searchDirectory( CONFIG.biasDir + "/*" + CONFIG.fitsExtensions[e], true ) );
   files = files.filter( p => File.extractName( p ).toLowerCase().indexOf( "master" ) >= 0 );
   console.writeln( "== keywords of " + files.length + " master-named bias file(s) ==" );
   for ( let i = 0; i < files.length; ++i )
   {
      console.writeln( "" );
      console.writeln( "---- " + files[i].substring( CONFIG.biasDir.length + 1 ) + " ----" );
      let k = readHeaderKeywords( files[i] );
      if ( k == null )
      {
         console.criticalln( "   cannot open" );
         continue;
      }
      let n = 0;
      for ( let name in k )
      {
         console.writeln( "   " + name + " = " + k[name] );
         ++n;
      }
      if ( n == 0 )
         console.warningln( "   (no FITS keywords at all)" );
   }
}

// dump FITS keywords from the first raw flat found - settles GAIN/OFFSET/etc.
function dumpSampleKeywords()
{
   let sessions = scanLibrary();
   if ( sessions.length == 0 )
   {
      console.criticalln( "no sessions found" );
      return;
   }
   let fp = sessions[0].rawDir + "/" + sessions[0].files[0];
   console.writeln( "== keywords: " + fp + " ==" );
   let ext = File.extractExtension( fp );
   let ff = new FileFormat( ext, true/*read*/, false/*write*/ );
   let inst = new FileFormatInstance( ff );
   if ( inst.open( fp, "verbosity 0" ).length == 0 )
   {
      console.criticalln( "cannot open file" );
      return;
   }
   let kw = inst.keywords;
   for ( let i = 0; i < kw.length; ++i )
      console.writeln( kw[i].name + " = " + kw[i].value + "   // " + kw[i].comment );
   inst.close();
}

// move a list of files into destDir with basename collision guard
// (used by normalize; nesting can repeat filenames)
function moveFilesInto( list, destDir, label )
{
   if ( list.length == 0 )
      return;
   if ( !File.directoryExists( destDir ) )
      File.createDirectory( destDir, true );
   let moved = 0, skipped = 0;
   for ( let k = 0; k < list.length; ++k )
   {
      let dst = destDir + "/" + File.extractName( list[k] ) + File.extractExtension( list[k] );
      if ( File.exists( dst ) )
      {
         console.warningln( "   name collision, NOT moved: " + list[k] );
         ++skipped;
         continue;
      }
      safeMoveFile( list[k], dst );
      ++moved;
   }
   console.writeln( "   moved " + moved + " " + label + " -> " + destDir +
                    ( skipped > 0 ? "  (" + skipped + " collision(s) left in place)" : "" ) );
}

// ------------------------------------------------------------- NORMALIZE ----
// Restructure date folders that hold loose FITS files directly (no FLAT/
// masters children): subs move into <date>/FLAT, master-named files into
// <date>/<mastersDirName>. Honors dryRun.
function normalizeSessions()
{
   let touched = 0;
   for ( let r = 0; r < CONFIG.flatsRoots.length; ++r )
   {
   let root = CONFIG.flatsRoots[r];
   if ( !File.directoryExists( root ) )
   {
      console.warningln( "flats root not found (skipped): " + root );
      continue;
   }
   let dates = listDir( root, true ).filter( isDateFolder ).sort();
   for ( let i = 0; i < dates.length; ++i )
   {
      if ( CONFIG.onlySessions.length > 0 && CONFIG.onlySessions.indexOf( dates[i] ) < 0 )
         continue;
      let dateDir = root + "/" + dates[i];
      let rawName = resolveChildDir( dateDir, CONFIG.rawDirName );
      let mastersName = resolveChildDir( dateDir, CONFIG.mastersDirName );

      // sources: loose FITS directly in the date folder, plus anything nested
      // under a subframes/ child (any depth) when no FLAT dir exists yet
      let sources = listDir( dateDir, false ).filter( hasFitsExtension )
                       .map( n => dateDir + "/" + n );

      let subframesNote = "";
      let rawDirPath = dateDir + "/" + rawName;
      if ( File.directoryExists( rawDirPath ) )
      {
         // raw dir exists: flatten any files nested in its subdirectories
         let nested = [];
         for ( let e = 0; e < CONFIG.fitsExtensions.length; ++e )
            nested = nested.concat(
               searchDirectory( rawDirPath + "/*" + CONFIG.fitsExtensions[e], true ) );
         nested = nested.filter( p => p.substring( 0, p.lastIndexOf( '/' ) ) != rawDirPath );
         if ( nested.length > 0 )
         {
            sources = sources.concat( nested );
            let dirsSeen = {};
            for ( let n = 0; n < nested.length; ++n )
            {
               let relp = nested[n].substring( rawDirPath.length + 1 );
               dirsSeen[ relp.substring( 0, relp.indexOf( '/' ) ) ] = true;
            }
            let dirNames = [];
            for ( let dn in dirsSeen )
               dirNames.push( dn );
            subframesNote = " (incl. " + nested.length + " nested under " + rawName + "/: " +
                            dirNames.join( ", " ) + ")";
            if ( dirNames.length > 1 )
               console.warningln( "   NOTE: " + dateDir + " has multiple sets (" + dirNames.join( ", " ) +
                                  ") which will be MERGED into one session - exclude via onlySessions if unwanted" );
         }
      }
      // nested-raw-named siblings (subframes/FlatWizard) are gathered whether
      // or not a FLAT dir already exists (empty-FLAT + subframes hybrids occur)
      {
         let children = listDir( dateDir, true );
         for ( let d = 0; d < children.length; ++d )
            if ( CONFIG.nestedRawDirNames.indexOf( children[d].toLowerCase() ) >= 0 )
            {
               let nested = [];
               for ( let e = 0; e < CONFIG.fitsExtensions.length; ++e )
                  nested = nested.concat(
                     searchDirectory( dateDir + "/" + children[d] + "/*" + CONFIG.fitsExtensions[e], true ) );
               sources = sources.concat( nested );
               subframesNote += " (incl. " + nested.length + " from " + children[d] + "/)";
               break;
            }
      }
      if ( sources.length == 0 )
         continue;

      let subs = [], masters = [];
      for ( let k = 0; k < sources.length; ++k )
         ( File.extractName( sources[k] ).toLowerCase().indexOf( "master" ) >= 0
             ? masters : subs ).push( sources[k] );

      console.writeln( dateDir + " : " + subs.length + " sub(s), " +
                       masters.length + " master(s)" + subframesNote );
      ++touched;

      if ( CONFIG.dryRun )
      {
         let dests = [];
         if ( subs.length > 0 )    dests.push( rawName + "/" );
         if ( masters.length > 0 ) dests.push( mastersName + "/" );
         console.writeln( "   DRY RUN - would move into " + dests.join( " and " ) );
         continue;
      }

      // move with basename collision guard (nesting can repeat filenames)
      moveFilesInto( subs,    dateDir + "/" + rawName,     "sub(s)" );
      moveFilesInto( masters, dateDir + "/" + mastersName, "master(s)" );
   }
   }
   console.writeln( touched == 0 ? "nothing to normalize - all date folders already structured"
                                 : "normalize complete: " + touched + " folder(s) processed" );
}

// ------------------------------------------------------------- SUMMARY ------
// recursive inventory of a date folder: sub count, master count, total bytes
// of FITS/XISF images (FLAT, quarantine, masters - whatever is present)
function inventoryDateDir( dateDir )
{
   let inv = { subs: 0, masters: 0, bytes: 0 };
   function walk( dir )
   {
      let f = new FileFind;
      if ( f.begin( dir + "/*" ) )
         do
         {
            if ( f.name == "." || f.name == ".." )
               continue;
            if ( f.isDirectory )
               walk( dir + "/" + f.name );
            else if ( hasFitsExtension( f.name ) )
            {
               inv.bytes += f.size;
               if ( f.name.toLowerCase().indexOf( "master" ) >= 0 )
                  ++inv.masters;
               else
                  ++inv.subs;
            }
         }
         while ( f.next() );
   }
   walk( dateDir );
   return inv;
}

function printSessionTable()
{
   let multiRoot = CONFIG.flatsRoots.length > 1;
   console.writeln( "" );
   console.writeln( "== SESSION SUMMARY ==" );
   console.writeln( format( "%-45s %10s %8s %10s", "Session", "Subframes", "Masters", "Size(GB)" ) );
   let tSubs = 0, tMasters = 0, tBytes = 0;
   for ( let r = 0; r < CONFIG.flatsRoots.length; ++r )
   {
      let root = CONFIG.flatsRoots[r];
      if ( !File.directoryExists( root ) )
         continue;
      let dates = listDir( root, true ).filter( isDateFolder ).sort();
      for ( let i = 0; i < dates.length; ++i )
      {
         let inv = inventoryDateDir( root + "/" + dates[i] );
         let label = multiRoot ? ( dates[i] + " [" + root + "]" ) : dates[i];
         console.writeln( format( "%-45s %10d %8d %10.2f",
                          label, inv.subs, inv.masters, inv.bytes / 1073741824 ) );
         tSubs += inv.subs;
         tMasters += inv.masters;
         tBytes += inv.bytes;
      }
   }
   console.writeln( format( "%-45s %10d %8d %10.2f", "TOTAL", tSubs, tMasters, tBytes / 1073741824 ) );
}

// ------------------------------------------------------------------ MAIN ----
function main()
{
   console.show();
   console.writeln( "FlatLibraryMasters  mode=" + CONFIG.mode +
                    "  dryRun=" + CONFIG.dryRun +
                    "  cleanup=" + ( CONFIG.quarantine ? "quarantine" : "delete" ) );

   if ( CONFIG.mode == "wbpp-args" )      { dumpWbppArguments();  return; }
   if ( CONFIG.mode == "keywords" )       { dumpSampleKeywords(); return; }
   if ( CONFIG.mode == "bias-keywords" )  { dumpBiasKeywords();   return; }
   if ( CONFIG.mode == "normalize" )      { normalizeSessions();  return; }

   const VALID_MODES = [ "scan", "run", "verify", "cleanup", "full" ];
   if ( VALID_MODES.indexOf( CONFIG.mode ) < 0 )
   {
      console.criticalln( "unknown mode '" + CONFIG.mode + "'  (valid: " +
                          VALID_MODES.join( ", " ) + ", wbpp-args, keywords, bias-keywords, normalize)" );
      return;
   }

   let sessions = scanLibrary( CONFIG.mode == "verify" );
   reportScan( sessions );
   if ( CONFIG.mode == "scan" )
   {
      printSessionTable();
      return;
   }

   if ( ( CONFIG.mode == "run" || CONFIG.mode == "full" ) && !CONFIG.dryRun )
      if ( resolveWbppPath() == null )
         return;

   let manifest = [];
   for ( let i = 0; i < sessions.length; ++i )
   {
      let s = sessions[i];

      if ( CONFIG.mode == "run" || CONFIG.mode == "full" )
         if ( !runSession( s ) )
         {
            manifest.push( s.name + " : WBPP run FAILED" );
            continue;
         }

      if ( CONFIG.mode == "verify" || CONFIG.mode == "cleanup" || CONFIG.mode == "full" )
      {
         if ( CONFIG.dryRun && CONFIG.mode == "full" && findMasterFlats( s.mastersDir ).length == 0 )
         {
            console.writeln( s.name + " : DRY RUN - skipping verify/cleanup (no masters generated in dry run)" );
            manifest.push( s.name + " : dry run, verification skipped" );
            continue;
         }
         let v = verifySession( s );
         console.writeln( s.name + " : verify " + ( v.ok ? "OK" : "FAILED" ) );
         for ( let k = 0; k < v.notes.length; ++k )
            console.writeln( "     " + v.notes[k] );
         manifest.push( s.name + " : " + ( v.ok ? "OK" : "FAILED" ) + " | " + v.notes.join( "; " ) );

         if ( CONFIG.mode == "cleanup" || CONFIG.mode == "full" )
            cleanupSession( s, v );
      }
   }

   let t = new Date;
   let stamp = format( "%04d-%02d-%02d_%02d%02d%02d",
                       t.getFullYear(), t.getMonth() + 1, t.getDate(),
                       t.getHours(), t.getMinutes(), t.getSeconds() );
   let mf = CONFIG.flatsRoots[0] + "/flat_masters_manifest_" + stamp + ".txt";
   File.writeTextFile( mf, manifest.join( "\n" ) + "\n" );
   console.writeln( "manifest written: " + mf );

   printSessionTable();
}

main();
