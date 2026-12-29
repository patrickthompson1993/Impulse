import Foundation

/// GitHub is an optional adapter. No tokens travel through WebKit. All endpoint
/// names, verbs and query parameters except validated integers are fixed here.
extension LocalTools {
    static var githubCLI: URL? {
        let paths = [NSHomeDirectory()+"/Library/Application Support/Impulse/Toolchains/gh/bin/gh",
                     "/opt/homebrew/bin/gh","/usr/local/bin/gh","/opt/local/bin/gh"]
        return paths.first(where:{ FileManager.default.isExecutableFile(atPath:$0) }).map { URL(fileURLWithPath:$0) }
    }

    func github(_ op:String, _ args:Payload, fixture:URL? = nil) throws -> Payload {
        let repo=try checkedRemote(args).address.github
        guard !repo.isEmpty else {throw IDEError("Choose a github.com remote to use pull requests.")}
        guard let executable=fixture ?? Self.githubCLI else {
            throw IDEError("Install GitHub CLI, then run gh auth login --hostname github.com in your terminal.")
        }
        func call(_ path:String, _ body:Payload?=nil) throws -> Any {
            var flags=["api","--hostname","github.com","-H","Accept: application/vnd.github+json","-X",body == nil ? "GET":"POST","repos/"+repo+path]
            if body != nil {flags += ["--input","-"]}
            let data=try body.map{try JSONSerialization.data(withJSONObject:$0)}
            let result=try launch(executable,flags,environment:[
                "GH_HOST":"github.com","GH_PROMPT_DISABLED":"1","GH_NO_UPDATE_NOTIFIER":"1",
                "GH_NO_EXTENSION_UPDATE_NOTIFIER":"1","NO_COLOR":"1","GH_PAGER":"cat"
            ],input:data)
            if result.code != 0 {
                let err=result.stderr.lowercased()
                if err.contains("401") || err.contains("auth login") || err.contains("gh_token") {
                    throw IDEError("Sign in once with gh auth login --hostname github.com in your terminal, then reload.")
                }
                if err.contains("404") || err.contains("403") {
                    throw IDEError("GitHub denied this request. Check the repository, account, access and rate limits.")
                }
                if err.contains("422") {
                    throw IDEError("GitHub rejected the change. Check the branches, existing pull requests and review rules.")
                }
                throw IDEError("The GitHub request failed. Check your connection and GitHub CLI login.")
            }
            guard let object=try? JSONSerialization.jsonObject(with:Data(result.stdout.utf8)) else {
                throw IDEError("The response from GitHub could not be read.")
            }
            return object
        }
        func object(_ path:String,_ body:Payload?=nil) throws -> Payload {
            guard let result=try call(path,body) as? Payload else {throw IDEError("Expected an object from GitHub.")}
            return result
        }
        func list(_ path:String) throws -> [Payload] {
            guard let result=try call(path) as? [Payload] else {throw IDEError("Expected a list from GitHub.")}
            return result
        }
        func text(_ obj:Payload,_ key:String,_ limit:Int=600) -> String {
            String((obj[key] as? String ?? "").prefix(limit))
        }
        func user(_ obj:Payload) -> String {text(obj["user"] as? Payload ?? [:],"login",100)}
        func pull(_ p:Payload) throws -> Payload {
            let head=p["head"] as? Payload ?? [:], base=p["base"] as? Payload ?? [:]
            guard let number=p["number"] as? Int,number>0,Self.objectID(text(head,"sha")) else {
                throw IDEError("GitHub did not return a valid pull request.")
            }
            let merged=p["merged"] as? Bool == true || p["merged_at"] is String
            return ["number":number,"title":text(p,"title"),"author":user(p),"state":merged ? "merged":text(p,"state"),
                    "draft":p["draft"] as? Bool ?? false,"base":text(base,"ref"),"head":text(head,"label"),
                    "sha":text(head,"sha"),"updated":text(p,"updated_at"),"url":"https://github.com/"+repo+"/pull/"+String(number)]
        }
        func input(_ name:String,_ max:Int,_ required:Bool=true) throws -> String {
            let value=(args[name] as? String ?? "").trimmingCharacters(in:.whitespacesAndNewlines)
            guard !value.contains("\0"),value.utf8.count<=max,!required || !value.isEmpty else {
                throw IDEError("Check the \(name). It must be under \(max+1) bytes\(required ? " and cannot be blank" : "").")
            }
            return value
        }
        let page=args["page"] as? Int ?? 1
        guard (1...1000).contains(page) else {throw IDEError("Choose a valid page.")}
        if op=="githubList" {
            let state=args["state"] as? String ?? "open"
            guard ["open","closed","all"].contains(state) else {throw IDEError("Invalid pull request filter.")}
            let items=try list("/pulls?state="+state+"&sort=updated&per_page=25&page="+String(page))
            return ["repository":repo,"items":try items.map(pull),"more":items.count==25]
        }
        if op=="githubCreate" {
            let head=try input("head",255),base=try input("base",255),title=try input("title",256)
            _ = try gitRef(head); _ = try gitRef(base)
            guard head != base,!title.contains("\n"), !title.contains("\r") else {
                throw IDEError("Use different published branches and a one-line title.")
            }
            let created=try object("/pulls",["title":title,"head":head,"base":base,
                "body":try input("body",32000,false),"draft":args["draft"] as? Bool ?? false])
            return try pull(created)
        }
        guard let number=args["number"] as? Int,(1...Int(Int32.max)).contains(number) else {
            throw IDEError("Choose a pull request first.")
        }
        let path="/pulls/"+String(number)
        let raw=try object(path)
        var pr=try pull(raw)
        if op=="githubDetail" {
            pr["body"]=text(raw,"body",32000)
            pr["files"]=raw["changed_files"] as? Int ?? 0
            pr["additions"]=raw["additions"] as? Int ?? 0
            pr["deletions"]=raw["deletions"] as? Int ?? 0
            pr["mergeable"]=raw["mergeable"] as? Bool ?? NSNull() as Any
            return pr
        }
        guard try args.string("sha")==pr.string("sha") else {
            throw IDEError("The author pushed another commit. Reload the pull request before continuing.")
        }
        let query="?per_page=25&page="+String(page)
        if op=="githubFiles" {
            let files=try list(path+"/files"+query).map{ f -> Payload in
                ["path":text(f,"filename",1024),"status":text(f,"status"),"patch":text(f,"patch",100000),
                 "additions":f["additions"] as? Int ?? 0,"deletions":f["deletions"] as? Int ?? 0]
            }
            let latest=try object(path)
            guard try pull(latest).string("sha")==pr.string("sha") else {
                throw IDEError("The diff changed during download. Reload the pull request.")
            }
            return ["items":files,"more":files.count==25]
        }
        if op=="githubDiscussion" {
            let kind=try args.string("kind")
            let suffix:String
            switch kind {
            case "conversation":suffix="/issues/"+String(number)+"/comments"
            case "reviews":suffix=path+"/reviews"
            case "inline":suffix=path+"/comments"
            case "checks":
                let response=try object("/commits/"+pr.string("sha")+"/check-runs"+query)
                let checks=(response["check_runs"] as? [Payload] ?? []).map{ c -> Payload in
                    ["author":text(c,"name"),"state":text(c,"conclusion").isEmpty ? text(c,"status"):text(c,"conclusion"),
                     "date":text(c,"completed_at"),"body":text(c["output"] as? Payload ?? [:],"title")]
                }
                return ["items":checks,"more":checks.count==25]
            default:throw IDEError("Choose a conversation, review, check or file comment.")
            }
            let comments=try list(suffix+query).map{ c -> Payload in
                ["author":user(c),"state":text(c,"state"),"date":text(c,kind=="reviews" ? "submitted_at":"created_at"),
                 "body":text(c,"body",32000),"path":text(c,"path",1024),"line":c["line"] as? Int ?? 0]
            }
            return ["items":comments,"more":comments.count==25]
        }
        guard op=="githubReview", pr["state"] as? String=="open" else {throw IDEError("Only open pull requests can be reviewed.")}
        let event=try args.string("event")
        guard ["REQUEST_CHANGES","APPROVE","COMMENT"].contains(event) else {throw IDEError("Choose a valid review action.")}
        let message=try input("body",32000,event != "APPROVE" || args["path"] is String)
        var review:Payload=["event":event,"commit_id":try pr.string("sha")]
        if let file=args["path"] as? String {
            guard event=="COMMENT",file.utf8.count<=1024, !file.isEmpty, let line=args["line"] as? Int, line>0,
                  let side=args["side"] as? String, ["LEFT","RIGHT"].contains(side) else {
                throw IDEError("Select an added or removed line in the diff before posting a comment.")
            }
            review["comments"]=[["path":file,"line":line,"side":side,"body":message] as Payload]
        } else if !message.isEmpty {review["body"]=message}
        let submitted=try object(path+"/reviews",review)
        return ["number":number,"state":text(submitted,"state"),"sha":try pr.string("sha")]
    }
}
