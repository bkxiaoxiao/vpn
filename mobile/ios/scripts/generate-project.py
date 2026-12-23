#!/usr/bin/env python3
"""Generate a dependency-free Xcode project; keeps target membership reviewable."""
import hashlib, json, pathlib, plistlib
root=pathlib.Path(__file__).resolve().parents[1]
objects={}
def uid(s): return hashlib.sha256(s.encode()).hexdigest()[:24].upper()
def add(key,isa,**kw):
    i=uid(key); objects[i]={'isa':isa,**kw}; return i
def file(path,kind): return add('file:'+path,'PBXFileReference',lastKnownFileType=kind,path=path,sourceTree='<group>')
def build(key,ref,**kw): return add('build:'+key,'PBXBuildFile',fileRef=ref,**kw)
shared=['Shared/EnterpriseAPI.swift','Shared/CoreController.swift','Shared/MobileConfig.swift','Shared/RoutePresentation.swift']
app=['Relay/RelayApp.swift','Relay/RelayModel.swift','Relay/ContentView.swift']
tunnel=['Tunnel/PacketTunnelProvider.swift','Tunnel/TunnelPlatform.swift']
test_paths=['Tests/RelayPolicyTests.swift']
refs={p:file(p,'sourcecode.swift') for p in shared+app+tunnel+test_paths}
lib=file('Frameworks/Libbox.xcframework','wrapper.xcframework')
privacy=file('Relay/PrivacyInfo.xcprivacy','text.xml')
assets=file('Relay/Assets.xcassets','folder.assetcatalog')
flags=file('../../client-assets/flags','folder')
flag_license=file('../../client-assets/FLAG-LICENSE','text')
app_product=add('app-product','PBXFileReference',explicitFileType='wrapper.application',path='Relay.app',sourceTree='BUILT_PRODUCTS_DIR')
ext_product=add('ext-product','PBXFileReference',explicitFileType='wrapper.app-extension',path='RelayTunnel.appex',sourceTree='BUILT_PRODUCTS_DIR')
products=add('products','PBXGroup',children=[app_product,ext_product],name='Products',sourceTree='<group>')
group=add('root-group','PBXGroup',children=list(refs.values())+[lib,privacy,assets,flags,flag_license,products],sourceTree='<group>')
common={'IPHONEOS_DEPLOYMENT_TARGET':'16.0','SWIFT_VERSION':'5.0','SDKROOT':'iphoneos','TARGETED_DEVICE_FAMILY':'1,2','CODE_SIGN_STYLE':'Automatic','CURRENT_PROJECT_VERSION':'2','MARKETING_VERSION':'0.1.1','CLANG_ENABLE_MODULES':'YES','SWIFT_STRICT_CONCURRENCY':'minimal','ENABLE_USER_SCRIPT_SANDBOXING':'YES','SUPPORTED_PLATFORMS':'iphoneos iphonesimulator','SUPPORTS_MACCATALYST':'NO','OTHER_LDFLAGS':['$(inherited)','-lresolv']}
def configs(key,settings):
    cs=[]
    for mode in ['Debug','Release']:
        opts={**common,**settings,'SWIFT_OPTIMIZATION_LEVEL':'-Onone' if mode=='Debug' else '-O','DEBUG_INFORMATION_FORMAT':'dwarf' if mode=='Debug' else 'dwarf-with-dsym'}
        cs.append(add(key+mode,'XCBuildConfiguration',name=mode,buildSettings=opts))
    return add(key+'configs','XCConfigurationList',buildConfigurations=cs,defaultConfigurationIsVisible='0',defaultConfigurationName='Release')
def sources(key,paths):return add(key+'sources','PBXSourcesBuildPhase',buildActionMask='2147483647',files=[build(key+p,refs[p]) for p in paths],runOnlyForDeploymentPostprocessing='0')
def frameworks(key,refs):return add(key+'frameworks','PBXFrameworksBuildPhase',buildActionMask='2147483647',files=[build(key+'link'+r,r) for r in refs],runOnlyForDeploymentPostprocessing='0')
def resources(key,files):return add(key+'resources','PBXResourcesBuildPhase',buildActionMask='2147483647',files=files,runOnlyForDeploymentPostprocessing='0')
embedlib=add('embedlib','PBXCopyFilesBuildPhase',buildActionMask='2147483647',dstPath='',dstSubfolderSpec='10',name='Embed Frameworks',files=[build('embedlib',lib,settings={'ATTRIBUTES':['CodeSignOnCopy','RemoveHeadersOnCopy']})],runOnlyForDeploymentPostprocessing='0')
embedext=add('embedext','PBXCopyFilesBuildPhase',buildActionMask='2147483647',dstPath='',dstSubfolderSpec='13',name='Embed App Extensions',files=[build('embedext',ext_product,settings={'ATTRIBUTES':['RemoveHeadersOnCopy']})],runOnlyForDeploymentPostprocessing='0')
ext=add('extension','PBXNativeTarget',name='RelayTunnel',productName='RelayTunnel',productReference=ext_product,productType='com.apple.product-type.app-extension',buildConfigurationList=configs('ext',{'PRODUCT_BUNDLE_IDENTIFIER':'cn.wlkey.relay.ios.tunnel','PRODUCT_NAME':'$(TARGET_NAME)','INFOPLIST_FILE':'Tunnel/Info.plist','CODE_SIGN_ENTITLEMENTS':'Tunnel/Tunnel.entitlements','APPLICATION_EXTENSION_API_ONLY':'YES','SKIP_INSTALL':'YES','FRAMEWORK_SEARCH_PATHS':['$(inherited)','$(PROJECT_DIR)/Frameworks'],'LD_RUNPATH_SEARCH_PATHS':['$(inherited)','@executable_path/Frameworks','@executable_path/../../Frameworks']}),buildPhases=[sources('ext',shared+tunnel),frameworks('ext',[lib]),resources('ext',[])],buildRules=[],dependencies=[])
proxy=add('targetproxy','PBXContainerItemProxy',containerPortal=uid('project'),proxyType='1',remoteGlobalIDString=ext,remoteInfo='RelayTunnel')
dependency=add('target-dependency','PBXTargetDependency',target=ext,targetProxy=proxy)
main=add('app','PBXNativeTarget',name='Relay',productName='Relay',productReference=app_product,productType='com.apple.product-type.application',buildConfigurationList=configs('app',{'PRODUCT_BUNDLE_IDENTIFIER':'cn.wlkey.relay.ios','PRODUCT_NAME':'$(TARGET_NAME)','INFOPLIST_FILE':'Relay/Info.plist','ASSETCATALOG_COMPILER_APPICON_NAME':'AppIcon','CODE_SIGN_ENTITLEMENTS':'Relay/Relay.entitlements','LD_RUNPATH_SEARCH_PATHS':['$(inherited)','@executable_path/Frameworks']}),buildPhases=[sources('app',shared+app),frameworks('app',[]),resources('app',[build('privacy',privacy),build('assets',assets),build('flags',flags),build('flag-license',flag_license)]),embedext],buildRules=[],dependencies=[dependency])
test_product=add('test-product','PBXFileReference',explicitFileType='wrapper.cfbundle',path='RelayTests.xctest',sourceTree='BUILT_PRODUCTS_DIR')
objects[products]['children'].append(test_product)
tests=add('tests','PBXNativeTarget',name='RelayTests',productName='RelayTests',productReference=test_product,productType='com.apple.product-type.bundle.unit-test',buildConfigurationList=configs('tests',{'PRODUCT_BUNDLE_IDENTIFIER':'cn.wlkey.relay.ios.tests','PRODUCT_NAME':'$(TARGET_NAME)','GENERATE_INFOPLIST_FILE':'YES','TEST_HOST':'$(BUILT_PRODUCTS_DIR)/Relay.app/Relay','BUNDLE_LOADER':'$(TEST_HOST)','ENABLE_TESTING_SEARCH_PATHS':'YES','FRAMEWORK_SEARCH_PATHS':['$(inherited)','$(PROJECT_DIR)/Frameworks']}),buildPhases=[sources('tests',shared+test_paths),frameworks('tests',[lib]),resources('tests',[])],buildRules=[],dependencies=[add('tests-dependency','PBXTargetDependency',target=main)])
project=add('project','PBXProject',attributes={'BuildIndependentTargetsInParallel':'YES','LastUpgradeCheck':'2600'},buildConfigurationList=configs('project',{}),compatibilityVersion='Xcode 14.0',developmentRegion='zh-Hans',hasScannedForEncodings='0',knownRegions=['en','zh-Hans','Base'],mainGroup=group,productRefGroup=products,projectDirPath='',projectRoot='',targets=[main,ext,tests])
def serialize(v):
    if isinstance(v,dict):return '{'+''.join(json.dumps(str(k))+ ' = '+serialize(x)+';\n' for k,x in v.items())+'}'
    if isinstance(v,list):return '('+','.join(serialize(x) for x in v)+')'
    return json.dumps(str(v))
directory=root/'Relay.xcodeproj';directory.mkdir(exist_ok=True)
(directory/'project.pbxproj').write_text('// !$*UTF8*$!\n'+serialize({'archiveVersion':'1','classes':{},'objectVersion':'56','objects':objects,'rootObject':project})+'\n')
schemes=directory/'xcshareddata/xcschemes';schemes.mkdir(parents=True,exist_ok=True)
(schemes/'Relay.xcscheme').write_text(f'''<?xml version="1.0" encoding="UTF-8"?>
<Scheme LastUpgradeVersion="2600" version="1.3"><BuildAction parallelizeBuildables="YES" buildImplicitDependencies="YES"><BuildActionEntries><BuildActionEntry buildForTesting="YES" buildForRunning="YES" buildForProfiling="YES" buildForArchiving="YES" buildForAnalyzing="YES"><BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="{main}" BuildableName="Relay.app" BlueprintName="Relay" ReferencedContainer="container:Relay.xcodeproj"/></BuildActionEntry></BuildActionEntries></BuildAction><TestAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.IDEFoundation.Launcher.LLDB" shouldUseLaunchSchemeArgsEnv="YES"><Testables><TestableReference skipped="NO"><BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="{tests}" BuildableName="RelayTests.xctest" BlueprintName="RelayTests" ReferencedContainer="container:Relay.xcodeproj"/></TestableReference></Testables></TestAction><LaunchAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.IDEFoundation.Launcher.LLDB" launchStyle="0" useCustomWorkingDirectory="NO" ignoresPersistentStateOnLaunch="NO" debugDocumentVersioning="YES" debugServiceExtension="internal" allowLocationSimulation="YES"><BuildableProductRunnable runnableDebuggingMode="0"><BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="{main}" BuildableName="Relay.app" BlueprintName="Relay" ReferencedContainer="container:Relay.xcodeproj"/></BuildableProductRunnable></LaunchAction><ArchiveAction buildConfiguration="Release" revealArchiveInOrganizer="YES"/></Scheme>''')
base={'CFBundleDevelopmentRegion':'zh-Hans','CFBundleExecutable':'$(EXECUTABLE_NAME)','CFBundleIdentifier':'$(PRODUCT_BUNDLE_IDENTIFIER)','CFBundleInfoDictionaryVersion':'6.0','CFBundleName':'$(PRODUCT_NAME)','CFBundleShortVersionString':'$(MARKETING_VERSION)','CFBundleVersion':'$(CURRENT_PROJECT_VERSION)','LSRequiresIPhoneOS':True,'NSAppTransportSecurity':{'NSAllowsLocalNetworking':True,'NSExceptionDomains':{'127.0.0.1':{'NSExceptionAllowsInsecureHTTPLoads':True}}}}
app_info={**base,'CFBundleDisplayName':'Relay 企业连接','CFBundlePackageType':'APPL','CFBundleURLTypes':[{'CFBundleURLName':'cn.wlkey.relay.ios.auth','CFBundleURLSchemes':['relay-enterprise-ios']}],'UILaunchScreen':{},'UISupportedInterfaceOrientations':['UIInterfaceOrientationPortrait','UIInterfaceOrientationPortraitUpsideDown','UIInterfaceOrientationLandscapeLeft','UIInterfaceOrientationLandscapeRight'],'UIApplicationSceneManifest':{'UIApplicationSupportsMultipleScenes':False}}
ext_info={**base,'CFBundleDisplayName':'Relay VPN','CFBundlePackageType':'XPC!','NSExtension':{'NSExtensionPointIdentifier':'com.apple.networkextension.packet-tunnel','NSExtensionPrincipalClass':'$(PRODUCT_MODULE_NAME).PacketTunnelProvider'}}
for path,data in [('Relay/Info.plist',app_info),('Tunnel/Info.plist',ext_info),('Relay/Relay.entitlements',{'com.apple.developer.networking.networkextension':['packet-tunnel-provider']}),('Tunnel/Tunnel.entitlements',{'com.apple.developer.networking.networkextension':['packet-tunnel-provider']}),('Relay/PrivacyInfo.xcprivacy',{'NSPrivacyTracking':False,'NSPrivacyCollectedDataTypes':[],'NSPrivacyAccessedAPITypes':[{'NSPrivacyAccessedAPIType':'NSPrivacyAccessedAPICategoryUserDefaults','NSPrivacyAccessedAPITypeReasons':['CA92.1']}]})]:
    with (root/path).open('wb') as f:plistlib.dump(data,f)
print(directory)
