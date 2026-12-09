using System.ComponentModel;
using System.Text.Json;
using Raccoon.ExecutionHost;

if(!OperatingSystem.IsWindows()||args.Length!=4||args[0]!="--probe"||args[3]!="--staged-test-runtime")
{
    Console.Error.WriteLine("Usage: Raccoon.ExecutionHost --probe <staged full python.exe path> <json|boundaries|broker|output-limit|timeout|memory|cancel> --staged-test-runtime");
    return 2;
}
try
{
    using var cancellation=new CancellationTokenSource();
    if(args[2]=="cancel")cancellation.CancelAfter(TimeSpan.FromSeconds(1));
    var result=await AppContainerProbe.Run(args[1],args[2],true,cancellation.Token);
    var correct=result.Status==(args[2] switch{
        "json" or "boundaries" or "broker" or "memory"=>AppContainerProbe.Status.Completed,
        "cancel"=>AppContainerProbe.Status.Cancelled,_=>AppContainerProbe.Status.ResourceLimit});
    if(args[2]=="json"&&correct){using var payload=JsonDocument.Parse(result.Output);
        correct=payload.RootElement.GetProperty("isolated").GetBoolean()&&!payload.RootElement.GetProperty("pathInherited").GetBoolean();}
    JsonElement? checks=null;
    if(args[2]=="boundaries"&&correct){using var payload=JsonDocument.Parse(result.Output);
        checks=payload.RootElement.Clone();
        correct=new[]{"taskWritable","outsideReadDenied","runtimeWriteDenied","networkDenied","childDenied"}.All(n=>payload.RootElement.GetProperty(n).GetBoolean());}
    if(args[2]=="broker"&&correct){using var payload=JsonDocument.Parse(result.Output);
        checks=payload.RootElement.Clone();
        correct=new[]{"approvedRead","wrongNonceDenied","wrongTaskDenied","wrongHandleDenied","pathFieldDenied","authorizedWrite","repeatWriteDenied"}
            .All(n=>payload.RootElement.GetProperty(n).GetBoolean());}
    if(args[2]=="memory"&&correct){using var payload=JsonDocument.Parse(result.Output);
        checks=payload.RootElement.Clone();correct=payload.RootElement.GetProperty("memoryDenied").GetBoolean();}
    Console.WriteLine(JsonSerializer.Serialize(new{correct,status=result.Status.ToString(),result.ExitCode,stdoutBytes=result.Output.Length,stderrBytes=result.ErrorOutput.Length,checks}));
    return correct?0:1;
}
catch(Win32Exception error){Console.Error.WriteLine($"ISOLATION_UNAVAILABLE {error.Message} ({error.NativeErrorCode})");return 1;}
catch(Exception error){Console.Error.WriteLine($"ISOLATION_UNAVAILABLE {error.GetType().Name}");return 1;}
