import Foundation
import Darwin

// Trust attaches to one folder, one remote name and its exact destination.
// Only Git sees credentials. URLs with embedded credentials and custom protocol
// handlers never make it to a preview, an event, a log or a subprocess.
struct GitAddress {
    let url: String
    let transport: String
    var github = ""

    init(_ value: String) throws {
        let failure = IDEError("Use an HTTPS URL without credentials, an SSH URL for git, or an absolute path to a local repository.")
        guard value.utf8.count <= 1024, value.rangeOfCharacter(from:.controlCharacters) == nil else { throw failure }
        if value.hasPrefix("/") {
            var data = stat()
            var canonical = [CChar](repeating:0,count:Int(PATH_MAX))
            guard value != "/", realpath(value,&canonical) != nil, String(cString:canonical) == value,
                  lstat(value,&data) == 0, data.st_mode & S_IFMT == S_IFDIR else {
                throw IDEError("Use the full, physical path of an existing local repository.")
            }
            self.url = value
            self.transport = "file"
            return
        }
        let pattern = #"^(https://|ssh://git@|git@)([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(:[0-9]{1,5})?([/:])([A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*)/?$"#
        guard let m = try NSRegularExpression(pattern:pattern).firstMatch(in:value,range:NSRange(value.startIndex...,in:value)) else { throw failure }
        func part(_ i: Int) -> String { Range(m.range(at:i),in:value).map{String(value[$0])} ?? "" }
        let scheme=part(1), host=part(2).lowercased(), port=part(3), path=part(5)
        let components=path.split(separator:"/").map(String.init)
        guard !host.contains(".."), components.allSatisfy({![".",".."].contains($0)}),
              scheme == "git@" ? (part(4)==":" && port.isEmpty) : part(4)=="/",
              port.isEmpty || (1...65535).contains(Int(port.dropFirst()) ?? 0) else { throw failure }
        self.url = value
        self.transport = scheme == "https://" ? "https":"ssh"
        if host=="github.com", port.isEmpty, components.count==2 {
            let repo=components[1].hasSuffix(".git") ? String(components[1].dropLast(4)):components[1]
            if !["",".",".."].contains(repo) { github=components[0]+"/"+repo }
        }
    }
}

struct GitDestination {
    let name: String
    let address: GitAddress
    let stamp: String
    var summary: Payload {
        ["name":name,"address":address.url,"stamp":stamp,"transport":address.transport,"github":address.github]
    }
}

extension LocalTools {
    func remoteName(_ raw: String) throws -> String {
        guard raw.range(of:#"^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$"#,options:.regularExpression) != nil,
              !raw.contains(".."), !raw.hasSuffix(".lock"), !raw.hasSuffix("."), raw.rangeOfCharacter(from:.controlCharacters) == nil else {
            throw IDEError("Use a simple remote name such as origin or upstream.")
        }
        return raw
    }

    func remoteConfig() throws {
        let keys = try git(["config","--local","--no-includes","--name-only","-z","--list"]).checked()
        for k in keys.lowercased().split(separator:"\0") {
            let key=String(k)
            if ["credential.","http.","url.","protocol.","transfer.","include.","includeif.","fsck.","fetch.fsck.","push.gpgsign","core.sshcommand","ssh.variant","core.askpass","gpg.","core.gitproxy","remote.pushdefault","core.proxycommand","core.alternaterefscommand"].contains(where:key.hasPrefix)
                || key.hasPrefix("remote.") && ![".fetch",".url",".tagopt",".prune",".prunetags"].contains(where:key.hasSuffix) {
                throw IDEError("This repository customizes remote transport or authentication. Use the terminal with your own Git settings.")
            }
        }
    }

    func destination(name: String, address: GitAddress) throws -> GitDestination {
        var info=stat()
        guard lstat(workspace.root.path,&info)==0 else { throw IDEError("The project moved.") }
        var fields=[workspace.root.path,String(info.st_dev),String(info.st_ino),name,address.url]
        if address.transport=="file" {
            guard lstat(address.url,&info)==0 else { throw IDEError("The local remote moved.") }
            fields += [String(info.st_dev),String(info.st_ino)]
        }
        return GitDestination(name:name,address:address,stamp:Self.gitDigest(fields))
    }

    func remote(_ name: String) throws -> GitDestination {
        let name = try remoteName(name)
        let urls=try git(["config","--local","--no-includes","--get-all","-z","remote."+name+".url"])
        let list=urls.stdout.split(separator:"\0",omittingEmptySubsequences:false)
        guard urls.code==0,list.count==2,list.last=="",let raw=list.first else {
            throw IDEError("Choose a remote with one destination for fetch and push.")
        }
        return try destination(name:name,address:GitAddress(String(raw)))
    }

    func checkedRemote(_ args: Payload) throws -> GitDestination {
        try checkRepository()
        try remoteConfig()
        let item=try remote(args.string("name"))
        guard try args.string("stamp")==item.stamp else { throw IDEError("The remote changed. Refresh the list and review the new destination.") }
        return item
    }

    func remoteSettings(_ op:String, _ args:Payload) throws -> Payload {
        try checkRepository()
        let names=try gitLine(["remote"]).split(separator:"\n").map(String.init)
        if op=="gitRemoteList" {
            let warning: String
            do { try remoteConfig(); warning="" } catch { warning=error.localizedDescription }
            let items=names.map { name -> Payload in
                do { return try remote(name).summary }
                catch { return ["name":(try? remoteName(name)) ?? "(unsupported name)","blocked":error.localizedDescription] }
            }
            return ["items":items,"warning":warning]
        }
        try remoteConfig()
        let name=try remoteName(args.string("name"))
        let action=try args.string("action")
        let item: GitDestination
        var title: String, detail: String
        var argv:[String]
        switch action {
        case "add":
            guard !names.contains(name) else {throw IDEError("This remote name is already configured.")}
            item=try destination(name:name,address:GitAddress(args.string("address")))
            title="Add "+name
            detail="Store this destination locally. Review it before enabling network access."
            argv=["remote","add","--",name,item.address.url]
        case "remove":
            item=try checkedRemote(args)
            title="Remove "+name
            detail="Remove the local remote configuration and its tracking branches. The remote repository will be unchanged."
            argv=["remote","remove","--",name]
        default: throw IDEError("Unknown remote action.")
        }
        let seal=Self.gitDigest([item.stamp]+argv)
        if op=="gitRemotePlan" {return ["title":title,"detail":detail,"address":item.address.url,"seal":seal]}
        guard op=="gitRemoteEdit",try args.string("seal")==seal, action=="add" || args["confirmation"] as? String==name else {
            throw IDEError("Review the remote again and confirm its exact name.")
        }
        _ = try git(argv).checked()
        return ["name":name]
    }

    /// Use a literal URL and an explicit refspec. A repository cannot select
    /// transport helpers, credential commands or a second push destination.
    private func transfer(_ item: GitDestination, _ cmd:[String]) throws -> String {
        let proto=item.address.transport
        var env=["GIT_ALLOW_PROTOCOL":proto,"GIT_SSH_VARIANT":"ssh",
                 "GIT_SSH_COMMAND":"/usr/bin/ssh -F /dev/null -oBatchMode=yes -oStrictHostKeyChecking=yes -oConnectTimeout=12"]
        if let sock=ProcessInfo.processInfo.environment["SSH_AUTH_SOCK"],sock.hasPrefix("/") {env["SSH_AUTH_SOCK"]=sock}
        let flags=["-c","protocol."+proto+".allow=always","-c","credential.helper=",
                   "-c","credential.helper=osxkeychain","-c","credential.interactive=false",
                   "-c","http.followRedirects=false","-c","fetch.fsckObjects=true",
                   "-c","fetch.writeCommitGraph=false","-c","fetch.recurseSubmodules=false",
                   "-c","push.recurseSubmodules=no","-c","push.gpgSign=false",
                   "-c","push.followTags=false","-c","core.askPass=/usr/bin/false"]
        let data=try git(flags+cmd,identity:env)
        guard data.code==0 else {
            let message=data.stderr.lowercased()
            if message.contains("stale info") || message.contains("rejected") || message.contains("non-fast-forward") {
                throw IDEError("Push rejected. Fetch again and review the destination and branch protection.")
            }
            if message.contains("authentication") || message.contains("username") || message.contains("permission denied") || message.contains("403") {
                throw IDEError("Git could not authenticate. Check macOS Keychain access or your SSH agent, then try again.")
            }
            if message.contains("couldn't find remote ref") {throw IDEError("The remote branch disappeared. Fetch with prune and choose another branch.")}
            if message.contains("host key verification") {throw IDEError("Verify the SSH host key in your terminal before connecting.")}
            throw IDEError("Git could not reach or update this remote. Check its address, access and connection in your terminal.")
        }
        return data.stdout
    }

    func fetch(_ item:GitDestination,prune:Bool,branch:String?=nil) throws -> Payload {
        let prefix="refs/remotes/"+item.name+"/"
        // An exact refspec makes a deleted branch fail before a pull preview.
        // A wildcard fetch without pruning would leave a usable stale tip.
        let source=try branch.map { try gitRef($0) } ?? "refs/heads/*"
        let refspec="+"+source+":"+prefix+(branch ?? "*")
        let format=["for-each-ref","--format=%(refname) %(objectname)",prefix]
        func tracking() throws -> [String:String] {
            var map=[String:String]()
            for line in try gitLine(format).split(separator:"\n") {
                let parts=line.split(separator:" ")
                if parts.count==2 {map[String(parts[0])]=String(parts[1])}
            }
            return map
        }
        let before=try tracking()
        _ = try transfer(item,["fetch","--quiet","--atomic","--no-recurse-submodules","--no-tags","--no-prune-tags","--no-write-fetch-head",
                               prune ? "--prune":"--no-prune","--",item.address.url,refspec])
        let after=try tracking()
        let changed=Set(before.keys).union(after.keys).filter{before[$0] != after[$0]}.sorted().map{String($0.dropFirst(prefix.count))}
        return ["name":item.name,"count":after.count,"changed":changed]
    }

    /// Bind the preview to the source commit, the exact remote address and the
    /// advertised destination commit. A second check inside send-pack prevents
    /// a race even after the user has confirmed the preview.
    func remoteOperation(_ op:String, _ args:Payload) throws -> Payload {
        let item=try checkedRemote(args)
        if op=="gitFetch" {
            let branch=args["branch"] as? String
            return try fetch(item,prune:branch==nil && args["prune"] as? Bool == true,branch:branch)
        }
        guard op=="gitPushPlan" || op=="gitPush" else {throw IDEError("Unknown remote operation.")}
        let source=try args.string("source"), destination=try args.string("destination")
        let from=try gitRef(source), target=try gitRef(destination)
        let head=try gitLine(["show-ref","--verify","--hash",from])
        guard Self.objectID(head) else {throw IDEError("Commit on a local branch before pushing.")}
        let advertised=try transfer(item,["ls-remote","--refs","--heads","--",item.address.url])
        var tips=[String:String]()
        for line in advertised.split(separator:"\n") {
            let pair=line.split(separator:"\t",maxSplits:1).map(String.init)
            guard pair.count==2,Self.objectID(pair[0]),pair[1].hasPrefix("refs/heads/") else {
                throw IDEError("Unable to verify the remote branch list.")
            }
            tips[pair[1]]=pair[0]
        }
        let old=tips[target] ?? ""
        let force=args["force"] as? Bool == true
        var rewrite=false
        var exclusions=[String]()
        if !old.isEmpty {
            guard try git(["cat-file","-e",old+"^{commit}"]).code==0 else {
                throw IDEError("Fetch this remote first. Its destination commit is missing locally.")
            }
            let ancestor=try git(["merge-base","--is-ancestor",old,head])
            guard ancestor.code==0 || ancestor.code==1 else {throw IDEError("Could not check whether a fast-forward is possible.")}
            rewrite=ancestor.code==1
            exclusions=["^"+old]
        } else {
            // Only exclude tips actually advertised by this destination.
            // Unknown tips make this a conservative preview.
            let tracked=try gitLine(["for-each-ref","--format=%(objectname)","refs/remotes/"+item.name+"/"])
            let known=Set(tracked.split(separator:"\n").map(String.init))
            exclusions=Set(tips.values).intersection(known).sorted().prefix(128).map{"^"+$0}
        }
        let seal=Self.gitDigest([item.stamp,from,head,target,old,force ? "lease":"normal"])
        if op=="gitPushPlan" {
            let range=[head]+exclusions+["--"]
            let count=try gitLine(["rev-list","--count"]+range)
            let commits=try gitTable(["log","--no-color","--no-show-signature","--date=short",
                                     "--pretty=format:%H%x00%P%x00%ad%x00%an%x00%D%x00%s","-100"]+range,
                                     ["id","parents","date","author","refs","title"])
            let lost=rewrite ? try gitLine(["rev-list","--count",head+".."+old,"--"]):"0"
            var preview:Payload=["name":item.name,"address":item.address.url,"source":source,"destination":destination,
                "head":head,"old":old,"seal":seal,"commits":commits,"count":Int(count) ?? commits.count,
                "rewrite":rewrite,"lost":Int(lost) ?? 0,"same":head==old,"allowed":head != old && (!rewrite || force),
                "confirm":rewrite ? destination : ""]
            if !old.isEmpty, head != old {preview["patch"]=try? patch(old,head)}
            return preview
        }
        guard try args.string("seal")==seal, head != old else {
            throw IDEError("The branch changed. Review the outgoing commits again.")
        }
        guard !rewrite || (force && args["confirmation"] as? String==destination) else {
            throw IDEError("This push would replace remote commits. Review a force-with-lease push and confirm the branch name.")
        }
        _ = try transfer(item,["push","--no-verify","--porcelain","--no-follow-tags","--force-with-lease="+target+":"+old,
                              "--",item.address.url,head+":"+target])
        // Refresh tracking without risking an automatic pull or changing HEAD.
        let tracking="refs/remotes/"+item.name+"/"+destination
        let previous=try? gitLine(["show-ref","--verify","--hash",tracking])
        let updated=(try? git(["update-ref","--no-deref",tracking,head,previous ?? ""]).code)==0
        return ["name":item.name,"destination":destination,"head":head,"updated":updated]
    }
}
