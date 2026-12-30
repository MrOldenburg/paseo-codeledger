// Reads a Unity project's C# the way Unity's compiler reads it, and prints its functions and what they use as JSON.
// Usage: Scanner <DotNetSdkRoslyn folder> <project folder>. Changes nothing in the project.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.Loader;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

static class Program
{
    static int Main(string[] args)
    {
        AssemblyLoadContext.Default.Resolving += (context, name) =>
        {
            string dll = Path.Combine(args[0], name.Name + ".dll");
            return File.Exists(dll) ? context.LoadFromAssemblyPath(dll) : null;
        };
        return Scanner.Run(Path.GetFullPath(args[1])); // apart from this method, so that the compiler's own dlls are found first
    }
}

class Piece
{
    public string Name, File, Code;
    public bool Rest, Entry;
    public string Key { get { return File + "\n" + Name; } }
}

static class Scanner
{
    const string Rest = "rest of file";
    static readonly HashSet<string> ByName = new HashSet<string> { "SendMessage", "SendMessageUpwards", "BroadcastMessage", "Invoke", "InvokeRepeating", "CancelInvoke", "StartCoroutine", "StopCoroutine", "GetMethod" };
    // Methods Unity calls by itself on scripts, windows and assets.
    static readonly HashSet<string> Messages = new HashSet<string>(("Awake Start Update FixedUpdate LateUpdate OnEnable OnDisable OnDestroy OnGUI OnValidate Reset OnApplicationFocus OnApplicationPause OnApplicationQuit "
        + "OnBecameInvisible OnBecameVisible OnCollisionEnter OnCollisionExit OnCollisionStay OnCollisionEnter2D OnCollisionExit2D OnCollisionStay2D OnTriggerEnter OnTriggerExit OnTriggerStay OnTriggerEnter2D OnTriggerExit2D OnTriggerStay2D "
        + "OnControllerColliderHit OnJointBreak OnParticleCollision OnParticleTrigger OnParticleSystemStopped OnAnimatorIK OnAnimatorMove OnAudioFilterRead OnDrawGizmos OnDrawGizmosSelected "
        + "OnMouseDown OnMouseDrag OnMouseEnter OnMouseExit OnMouseOver OnMouseUp OnMouseUpAsButton OnPreCull OnPreRender OnPostRender OnRenderImage OnRenderObject OnWillRenderObject "
        + "OnTransformChildrenChanged OnTransformParentChanged OnRectTransformDimensionsChange OnFocus OnLostFocus OnHierarchyChange OnProjectChange OnSelectionChange OnInspectorUpdate OnWizardCreate CreateGUI "
        + "OnPreprocessTexture OnPostprocessTexture OnPreprocessModel OnPostprocessModel OnPreprocessAudio OnPostprocessAudio OnPreprocessAsset OnPostprocessAllAssets").Split(' '));
    static readonly HashSet<string> Marks = new HashSet<string> { "RuntimeInitializeOnLoadMethodAttribute", "InitializeOnLoadMethodAttribute", "MenuItem", "ContextMenu", "PreserveAttribute", "DidReloadScripts", "PostProcessBuildAttribute", "OnOpenAssetAttribute", "SettingsProviderAttribute", "TestAttribute", "UnityTestAttribute" };

    static readonly ConcurrentDictionary<string, Piece> pieces = new ConcurrentDictionary<string, Piece>();
    static readonly ConcurrentDictionary<(string, string), bool> links = new ConcurrentDictionary<(string, string), bool>();
    static readonly ConcurrentBag<string> errors = new ConcurrentBag<string>();
    static string scripts = "";

    public static int Run(string root)
    {
        // The newest settings Unity compiled each part with. "P" builds are the game itself, "E" the editor.
        string bee = Path.Combine(root, "Library/Bee/artifacts");
        string Newest(string file, Func<string, bool> of) => !Directory.Exists(bee) ? null : Directory.GetDirectories(bee, "*.dag").Where(of).Select(d => Path.Combine(d, file)).Where(File.Exists).OrderByDescending(File.GetLastWriteTimeUtc).FirstOrDefault();
        string game = Newest("Assembly-CSharp.rsp", d => d.EndsWith("P.dag")), editor = Newest("Assembly-CSharp-Editor.rsp", d => true) ?? Newest("Assembly-CSharp.rsp", d => d.EndsWith("E.dag"));
        if (game == null && editor == null) { Console.Error.WriteLine("Unity has not compiled this project yet. Open or build it once, then scan again."); return 2; }

        // Kinds of file a script can start a method from: "-executeMethod Some.Class.Run".
        string tools = Path.Combine(root, "tools");
        if (Directory.Exists(tools)) scripts = string.Join("\n", Directory.GetFiles(tools, "*.*", SearchOption.AllDirectories).Where(f => Regex.IsMatch(f, @"\.(sh|py|ps1|bat)$")).Select(File.ReadAllText));

        string[] all = Directory.GetFiles(Path.Combine(root, "Assets"), "*.cs", SearchOption.AllDirectories).OrderBy(f => f, StringComparer.Ordinal).ToArray();
        // ponytail: all of Assets counts as one assembly. Own .asmdef files would need one pass each; stop instead of guessing.
        string own = Directory.GetFiles(Path.Combine(root, "Assets"), "*.asmdef", SearchOption.AllDirectories).FirstOrDefault();
        if (own != null) { Console.Error.WriteLine("This scanner can't read projects with .asmdef files yet: " + own); return 2; }
        // Two passes, because code between #if lines differs between the game and the editor.
        if (game != null) Pass(root, game, all.Where(f => !Editor(f)).ToArray());
        if (editor != null) Pass(root, editor, all);
        if (!errors.IsEmpty) { Console.Error.WriteLine("The code does not compile:\n" + string.Join("\n", errors.Distinct().OrderBy(e => e, StringComparer.Ordinal).Take(20))); return 3; }

        using (Stream o = Console.OpenStandardOutput())
        using (Utf8JsonWriter j = new Utf8JsonWriter(o))
        {
            List<Piece> list = pieces.Values.OrderBy(p => p.File, StringComparer.Ordinal).ThenBy(p => p.Name, StringComparer.Ordinal).ToList();
            Dictionary<string, int> at = list.Select((p, i) => (p, i)).ToDictionary(x => x.p.Key, x => x.i);
            j.WriteStartObject();
            j.WriteStartArray("pieces");
            foreach (Piece p in list)
            {
                j.WriteStartObject();
                j.WriteString("name", p.Name); j.WriteString("file", p.File); j.WriteString("kind", p.Rest ? Rest : "function"); j.WriteBoolean("entryPoint", p.Entry); j.WriteString("code", p.Code);
                j.WriteEndObject();
            }
            j.WriteEndArray();
            j.WriteStartArray("links"); // pairs of places in "pieces"
            foreach ((int a, int b) in links.Keys.Select(l => (at[l.Item1], at[l.Item2])).OrderBy(l => l)) { j.WriteStartArray(); j.WriteNumberValue(a); j.WriteNumberValue(b); j.WriteEndArray(); }
            j.WriteEndArray();
            j.WriteEndObject();
        }
        return 0;
    }

    static void Pass(string root, string rsp, string[] files)
    {
        string[] lines = File.ReadAllLines(rsp);
        IEnumerable<string> Values(string flag) => lines.Where(l => l.StartsWith(flag)).Select(l => l.Substring(flag.Length).Trim('"'));
        LanguageVersionFacts.TryParse(Values("-langversion:").FirstOrDefault() ?? "9.0", out LanguageVersion version);
        CSharpParseOptions options = new CSharpParseOptions(version, DocumentationMode.Parse, SourceCodeKind.Regular, Values("-define:"));
        SyntaxTree[] trees = files.AsParallel().AsOrdered().Select(f => CSharpSyntaxTree.ParseText(File.ReadAllText(f), options, Path.GetRelativePath(root, f).Replace('\\', '/'), Encoding.UTF8)).ToArray();
        // The project's own dlls are left out: their code is in this pass already.
        List<MetadataReference> refs = Values("-r:").Select(r => Path.Combine(root, r)).Where(r => File.Exists(r) && !Path.GetFileName(r).StartsWith("Assembly-CSharp")).Select(r => (MetadataReference)MetadataReference.CreateFromFile(r)).ToList();
        CSharpCompilation code = CSharpCompilation.Create("scan", trees, refs, new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, allowUnsafe: lines.Any(l => l.StartsWith("-unsafe") || l.StartsWith("/unsafe"))));

        // Which piece each function belongs to.
        Dictionary<SyntaxNode, Piece> of = new Dictionary<SyntaxNode, Piece>();
        Dictionary<SyntaxTree, Piece> rest = new Dictionary<SyntaxTree, Piece>();
        foreach (SyntaxTree tree in trees)
        {
            List<SyntaxNode> found = tree.GetRoot().DescendantNodes(n => !IsFunction(n)).Where(IsFunction).ToList();
            string text = tree.ToString();
            StringBuilder left = new StringBuilder();
            int from = 0;
            foreach (IGrouping<string, SyntaxNode> same in found.GroupBy(Name))
                foreach (SyntaxNode n in same)
                {
                    // ponytail: only overloads carry their parameters, so a first overload renames the old one and starts its history anew.
                    string name = same.Count() == 1 ? same.Key : same.Key + Parameters(n);
                    of[n] = new Piece { Name = name, File = tree.FilePath, Code = Tidy(n.ToFullString()) };
                }
            foreach (SyntaxNode n in found) { left.Append(text, from, n.FullSpan.Start - from); from = n.FullSpan.End; }
            left.Append(text, from, text.Length - from);
            rest[tree] = new Piece { Name = Rest, File = tree.FilePath, Rest = true, Code = Tidy(Regex.Replace(left.ToString(), @"(\r?\n[ \t]*){3,}", "\n\n")) };
        }
        // Overriding methods and those that fulfil an interface: whoever calls the first may well run the second.
        Dictionary<ISymbol, List<Piece>> stands = new Dictionary<ISymbol, List<Piece>>(SymbolEqualityComparer.Default);
        foreach (SyntaxTree tree in trees)
        {
            SemanticModel model = code.GetSemanticModel(tree);
            foreach (KeyValuePair<SyntaxNode, Piece> p in of.Where(p => p.Key.SyntaxTree == tree).ToList())
            {
                ISymbol s = model.GetDeclaredSymbol(p.Key);
                if (s == null) continue;
                foreach (ISymbol above in Above(s))
                {
                    if (above.DeclaringSyntaxReferences.Length == 0) { p.Value.Entry = true; continue; } // Unity or .NET calls it
                    if (!stands.TryGetValue(above.OriginalDefinition, out List<Piece> list)) stands[above.OriginalDefinition] = list = new List<Piece>();
                    list.Add(p.Value);
                }
                p.Value.Entry |= Called(s) || Editor(p.Value.File) && s is IMethodSymbol { IsStatic: true, DeclaredAccessibility: Accessibility.Public } m && m.Parameters.Length == 0; // "-executeMethod" on the command line can start any of these
            }
        }
        ILookup<string, Piece> named = of.Where(p => p.Key is MethodDeclarationSyntax).ToLookup(p => ((MethodDeclarationSyntax)p.Key).Identifier.Text, p => p.Value);

        foreach (Piece p in of.Values.Concat(rest.Values))
            pieces.AddOrUpdate(p.Key, p, (_, old) => { old.Entry |= p.Entry; return old; });

        Parallel.ForEach(trees, tree =>
        {
            SemanticModel model = code.GetSemanticModel(tree);
            foreach (Diagnostic d in model.GetDiagnostics()) if (d.Severity == DiagnosticSeverity.Error) errors.Add(d.ToString());
            foreach (SyntaxNode n in tree.GetRoot().DescendantNodes())
            {
                if (!(n is ExpressionSyntax || n is ConstructorInitializerSyntax || n is ForEachStatementSyntax)) continue;
                SyntaxNode home = n.AncestorsAndSelf().FirstOrDefault(of.ContainsKey);
                Piece me = home != null ? of[home] : rest[tree];
                void Uses(ISymbol s)
                {
                    if (s == null) return;
                    if (s is IMethodSymbol m) s = m.ReducedFrom ?? m;
                    s = s.OriginalDefinition;
                    foreach (Piece to in Homes(s, of, rest)) Link(me, to);
                    if (stands.TryGetValue(s, out List<Piece> others)) foreach (Piece to in others) Link(me, to);
                }
                if (n is ForEachStatementSyntax each) { ForEachStatementInfo info = model.GetForEachStatementInfo(each); Uses(info.GetEnumeratorMethod); Uses(info.MoveNextMethod); Uses(info.CurrentProperty); continue; }
                SymbolInfo at = model.GetSymbolInfo(n);
                if (at.Symbol != null) Uses(at.Symbol);
                else foreach (ISymbol s in at.CandidateSymbols) Uses(s); // nameof(Method)
                if (n is ExpressionSyntax e) Uses(model.GetConversion(e).MethodSymbol);
                if (n is InvocationExpressionSyntax call && ByName.Contains(CalledName(call)))
                    foreach (LiteralExpressionSyntax l in call.ArgumentList.Arguments.Select(a => a.Expression).OfType<LiteralExpressionSyntax>())
                        foreach (Piece to in named[l.Token.ValueText]) Link(me, to);
            }
        });
    }

    static bool Editor(string f) => f.Replace('\\', '/').Contains("/Editor/");
    static void Link(Piece from, Piece to) { if (from.Key != to.Key) links[(from.Key, to.Key)] = true; }

    static string CalledName(InvocationExpressionSyntax call)
    {
        ExpressionSyntax e = call.Expression;
        return e is MemberAccessExpressionSyntax m ? m.Name.Identifier.Text : e is MemberBindingExpressionSyntax b ? b.Name.Identifier.Text : e is SimpleNameSyntax s ? s.Identifier.Text : "";
    }

    /// Where a used thing is written: its own piece, or the rest of the file for a field, a constant or a plain property.
    static IEnumerable<Piece> Homes(ISymbol s, Dictionary<SyntaxNode, Piece> of, Dictionary<SyntaxTree, Piece> rest)
    {
        if (!(s is IMethodSymbol || s is IPropertySymbol || s is IFieldSymbol || s is IEventSymbol)) yield break;
        foreach (SyntaxReference r in s.DeclaringSyntaxReferences)
        {
            SyntaxNode n = r.GetSyntax();
            if (s is IMethodSymbol && n is TypeDeclarationSyntax) continue; // a constructor nobody wrote
            SyntaxNode home = n.AncestorsAndSelf().FirstOrDefault(of.ContainsKey);
            yield return home != null ? of[home] : rest[n.SyntaxTree];
        }
    }

    static bool IsFunction(SyntaxNode n)
    {
        if (n is BaseMethodDeclarationSyntax m) return m.Body != null || m.ExpressionBody != null;
        if (n is PropertyDeclarationSyntax p && p.ExpressionBody != null || n is IndexerDeclarationSyntax i && i.ExpressionBody != null) return true;
        return n is BasePropertyDeclarationSyntax b && b.AccessorList != null && b.AccessorList.Accessors.Any(a => a.Body != null || a.ExpressionBody != null);
    }

    static string Name(SyntaxNode n)
    {
        string own = n switch
        {
            MethodDeclarationSyntax m => (m.ExplicitInterfaceSpecifier != null ? m.ExplicitInterfaceSpecifier.ToString() : "") + m.Identifier.Text,
            ConstructorDeclarationSyntax c => c.Modifiers.Any(SyntaxKind.StaticKeyword) ? "static constructor" : "constructor",
            DestructorDeclarationSyntax _ => "destructor",
            OperatorDeclarationSyntax o => "operator " + o.OperatorToken.Text,
            ConversionOperatorDeclarationSyntax o => "operator " + o.Type,
            PropertyDeclarationSyntax p => (p.ExplicitInterfaceSpecifier != null ? p.ExplicitInterfaceSpecifier.ToString() : "") + p.Identifier.Text,
            EventDeclarationSyntax e => e.Identifier.Text,
            _ => "this[]",
        };
        return string.Join(".", n.Ancestors().OfType<BaseTypeDeclarationSyntax>().Select(t => t.Identifier.Text).Reverse().Append(own));
    }

    static string Parameters(SyntaxNode n)
    {
        BaseParameterListSyntax list = n is BaseMethodDeclarationSyntax m ? m.ParameterList : n is IndexerDeclarationSyntax i ? (BaseParameterListSyntax)i.ParameterList : null;
        string types = n is MethodDeclarationSyntax g && g.TypeParameterList != null ? g.TypeParameterList.ToString() : "";
        return types + "(" + (list == null ? "" : string.Join(", ", list.Parameters.Select(p => (p.Modifiers.Any() ? p.Modifiers + " " : "") + p.Type))) + ")";
    }

    static IEnumerable<ISymbol> Above(ISymbol s)
    {
        for (ISymbol o = Over(s); o != null; o = Over(o)) yield return o;
        if (s.ContainingType == null) yield break;
        foreach (INamedTypeSymbol i in s.ContainingType.AllInterfaces)
            foreach (ISymbol member in i.GetMembers())
                if (SymbolEqualityComparer.Default.Equals(s.ContainingType.FindImplementationForInterfaceMember(member), s)) yield return member;
    }
    static ISymbol Over(ISymbol s) => s is IMethodSymbol m ? m.OverriddenMethod : s is IPropertySymbol p ? p.OverriddenProperty : s is IEventSymbol e ? (ISymbol)e.OverriddenEvent : null;

    /// Started by Unity, .NET or a script in tools/, and not by the project's own code.
    static bool Called(ISymbol s)
    {
        if (!(s is IMethodSymbol m)) return false;
        if (m.MethodKind == MethodKind.StaticConstructor || m.MethodKind == MethodKind.Destructor || m.IsStatic && m.Name == "Main") return true;
        if (m.GetAttributes().Any(a => a.AttributeClass != null && Marks.Contains(a.AttributeClass.Name))) return true;
        if (Messages.Contains(m.Name)) for (INamedTypeSymbol t = m.ContainingType; t != null; t = t.BaseType) if (t.ContainingNamespace.ToString().StartsWith("Unity")) return true;
        return m.IsStatic && m.DeclaredAccessibility == Accessibility.Public && scripts.Contains(m.ContainingType.Name + "." + m.Name);
    }

    static string Tidy(string code) => code.Replace("\r\n", "\n").Trim('\n', ' ', '\t');
}
