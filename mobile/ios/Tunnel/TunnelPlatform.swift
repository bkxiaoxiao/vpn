import Foundation
import Network
import NetworkExtension
import Libbox

// The official libbox TUN interface owns packet processing. No local HTTP proxy is used.
final class TunnelPlatform: NSObject, LibboxPlatformInterfaceProtocol, LibboxCommandServerHandlerProtocol {
    private weak var provider:PacketTunnelProvider?
    private var monitor:NWPathMonitor?
    init(provider:PacketTunnelProvider){self.provider=provider}
    func openTun(_ options:LibboxTunOptionsProtocol?,ret0_:UnsafeMutablePointer<Int32>?) throws {
        guard let options,let ret0_,let provider else{throw RelayFailure("VPN 隧道参数无效")}
        let settings=NEPacketTunnelNetworkSettings(tunnelRemoteAddress:"127.0.0.1");settings.mtu=NSNumber(value:options.getMTU())
        var addresses:[String]=[],masks:[String]=[]
        if let it=options.getInet4Address(){while it.hasNext(){if let p=it.next(){addresses.append(p.address());masks.append(p.mask())}}}
        let ipv4=NEIPv4Settings(addresses:addresses,subnetMasks:masks);ipv4.includedRoutes=[.default()];settings.ipv4Settings=ipv4
        var a6:[String]=[],prefixes:[NSNumber]=[]
        if let it=options.getInet6Address(){while it.hasNext(){if let p=it.next(){a6.append(p.address());prefixes.append(NSNumber(value:p.prefix()))}}}
        let ipv6=NEIPv6Settings(addresses:a6,networkPrefixLengths:prefixes);ipv6.includedRoutes=[.default()];settings.ipv6Settings=ipv6
        let dns=try options.getDNSServerAddress();let dnsSettings=NEDNSSettings(servers:[dns.value]);dnsSettings.matchDomains=[""];settings.dnsSettings=dnsSettings
        let semaphore=DispatchSemaphore(value:0);let result=SettingsResult()
        provider.setTunnelNetworkSettings(settings){error in result.error=error;semaphore.signal()}
        guard semaphore.wait(timeout:.now()+20) == .success else{throw RelayFailure("系统 VPN 配置超时")};if let error=result.error{throw error}
        // libbox locates the utun descriptor using the public Darwin socket APIs.
        let fd=LibboxGetTunnelFileDescriptor();guard fd>=0 else{throw RelayFailure("系统未提供 VPN 隧道描述符")};ret0_.pointee=fd
    }
    func usePlatformAutoDetectControl()->Bool{false}
    func autoDetectControl(_ fd:Int32)throws{}
    func useProcFS()->Bool{false}
    func findConnectionOwner(_ ipProtocol:Int32,sourceAddress:String?,sourcePort:Int32,destinationAddress:String?,destinationPort:Int32)throws->LibboxConnectionOwner{throw RelayFailure("iOS 不提供其他应用的进程身份")}
    func startDefaultInterfaceMonitor(_ listener:LibboxInterfaceUpdateListenerProtocol?)throws {
        guard let listener else{return};let m=NWPathMonitor();monitor=m;let ready=DispatchSemaphore(value:0)
        m.pathUpdateHandler={path in if let it=path.availableInterfaces.first,path.status != .unsatisfied {listener.updateDefaultInterface(it.name,interfaceIndex:Int32(it.index),isExpensive:path.isExpensive,isConstrained:path.isConstrained)}else{listener.updateDefaultInterface("",interfaceIndex:-1,isExpensive:false,isConstrained:false)};ready.signal()}
        m.start(queue:DispatchQueue(label:"relay.network"));guard ready.wait(timeout:.now()+10) == .success else{throw RelayFailure("无法确认底层网络")}
    }
    func closeDefaultInterfaceMonitor(_ listener:LibboxInterfaceUpdateListenerProtocol?)throws {monitor?.cancel();monitor=nil}
    func getInterfaces()throws->LibboxNetworkInterfaceIteratorProtocol {
        let interfaces=monitor?.currentPath.availableInterfaces ?? []
        return InterfaceList(interfaces.map{it in let n=LibboxNetworkInterface();n.name=it.name;n.index=Int32(it.index);n.mtu=1500;n.flags=65;switch it.type{case .wifi:n.type=LibboxInterfaceTypeWIFI;case .cellular:n.type=LibboxInterfaceTypeCellular;case .wiredEthernet:n.type=LibboxInterfaceTypeEthernet;default:n.type=LibboxInterfaceTypeOther};return n})
    }
    func underNetworkExtension()->Bool{true}
    func includeAllNetworks()->Bool{false}
    func readWIFIState()->LibboxWIFIState?{nil}
    func systemCertificates()->LibboxStringIteratorProtocol?{nil}
    func localDNSTransport()->LibboxLocalDNSTransportProtocol?{nil}
    func clearDNSCache(){}
    func send(_ notification:LibboxNotification?)throws{}
    func serviceStop()throws{Task{await provider?.engine.stop();provider?.cancelTunnelWithError(nil)}}
    func serviceReload()throws{Task{_ = try? await provider?.engine.handle(["action":"sync"])}}
    func getSystemProxyStatus()throws->LibboxSystemProxyStatus{LibboxSystemProxyStatus()}
    func setSystemProxyEnabled(_ enabled:Bool)throws{}
    func writeDebugMessage(_ message:String?){}
}
private final class SettingsResult: @unchecked Sendable {var error:Error?}
private final class InterfaceList:NSObject,LibboxNetworkInterfaceIteratorProtocol {
    private var values:[LibboxNetworkInterface];private var index=0
    init(_ v:[LibboxNetworkInterface]){values=v}
    func hasNext()->Bool{index<values.count}
    func next()->LibboxNetworkInterface?{guard hasNext() else{return nil};defer{index+=1};return values[index]}
}
